'use strict';
// Saved organisation from main (ticket 14): the window names a vault and the verb's values; main adds where the
// vault's record folder is and the ids of its stored folders. The engine's own tests are tests/test_organisation.py.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');

const tasks = () => import('../mediawell-tasks.mjs');
const MEMBERS = ['1'.repeat(32), '2'.repeat(32)];
const PLACE = { record: { path: '/made-up/record', device: '1', inode: '2' }, folders: [{ id: '1'.repeat(32), path: '/made-up/one', device: '1', inode: '3' }] };
const ITEM = '1'.repeat(32) + '/Canal-01.jpg';
const ENTRY = { type: 'gallery', name: 'Canals and bridges', filter: { category: 'Waterways', kinds: ['image'] }, layout: 'gallery' };

function fixture() {
  const calls = [];
  const runtime = { async browseControl(operation, body) { calls.push([operation, body]); return Response.json({ ok: true }); } };
  const vaults = { workPlace: async () => PLACE, recordPlace: async () => ({ ...PLACE, members: MEMBERS }), stillHeld: () => true, opened: () => ['a'] };
  return { calls, runtime, vaults };
}

function installed({ installTaskIpc }, authority, validateMain = event => { if (event !== 'trusted') throw Error('Untrusted frame'); }) {
  const handlers = new Map();
  const channels = installTaskIpc({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, validateMain, authority });
  return { handlers, channels };
}

test('the four verbs carry only the vault, their values and the record place with the stored folder ids', async () => {
  const module = await tasks();
  const { calls, runtime, vaults } = fixture();
  const { handlers } = installed(module, module.createTaskAuthority({ runtime, vaults }));
  await handlers.get('mediawell:task-organisations')('trusted', 'a');
  await handlers.get('mediawell:task-saveOrganisation')('trusted', 'a', ENTRY, null);
  await handlers.get('mediawell:task-removeOrganisation')('trusted', 'a', '0123456789abcdef', 'r'.repeat(64));
  await handlers.get('mediawell:task-setCategories')('trusted', 'a', ITEM, ['Waterways', 'Bridges'], 'r'.repeat(64));
  assert.deepEqual(calls.map(([operation, body]) => [operation, body.verb, body.args]), [
    ['task', 'organisations', {}],
    ['task', 'saveOrganisation', { entry: ENTRY, revision: null }],
    ['task', 'removeOrganisation', { id: '0123456789abcdef', revision: 'r'.repeat(64) }],
    ['task', 'setCategories', { path: ITEM, tags: ['Waterways', 'Bridges'], revision: 'r'.repeat(64) }]]);
  for (const [, body] of calls) assert.deepEqual(body.members, MEMBERS, `${body.verb} goes with the stored folders`);
});

test('extra arguments and an untrusted frame are refused before the engine is asked', async () => {
  const module = await tasks();
  const { calls, runtime, vaults } = fixture();
  const { handlers } = installed(module, module.createTaskAuthority({ runtime, vaults }));
  assert.throws(() => handlers.get('mediawell:task-organisations')('trusted', 'a', '/Users/someone'), /Invalid task request/);
  assert.throws(() => handlers.get('mediawell:task-saveOrganisation')('trusted', 'a', ENTRY, null, 'more'), /Invalid task request/);
  assert.throws(() => handlers.get('mediawell:task-removeOrganisation')('trusted', 'a', 'id', 'rev', 'more'), /Invalid task request/);
  assert.throws(() => handlers.get('mediawell:task-setCategories')('trusted', 'a', ITEM, [], null, '/etc'), /Invalid task request/);
  assert.throws(() => handlers.get('mediawell:task-saveOrganisation')('untrusted', 'a', ENTRY, null), /Untrusted frame/);
  assert.equal(calls.length, 0);
});

test('a gallery of an away folder stays reachable; a closed vault sends nothing', async () => {
  const module = await tasks();
  const { calls, runtime, vaults } = fixture();
  vaults.workPlace = async () => null;                                      // every folder away
  vaults.recordPlace = async () => ({ ...PLACE, folders: [], members: MEMBERS });
  const authority = module.createTaskAuthority({ runtime, vaults });
  await authority.organisations('a');
  await authority.saveOrganisation('a', ENTRY, null);
  assert.deepEqual(calls.map(([, body]) => body.folders), [[], []]);
  vaults.recordPlace = async () => null;
  await assert.rejects(authority.organisations('a'), /not open/);
  await assert.rejects(authority.setCategories('a', ITEM, ['x'], null), /not open/);
  assert.equal(calls.length, 2);
});

for (const during of ['reply', 'decode']) {
  test(`organisations refuses revocation during ${during}; a save keeps its committed answer`, async () => {
    const { createTaskAuthority, STILL_HELD } = await tasks();
    assert.ok(STILL_HELD.includes('organisations'));
    for (const verb of ['saveOrganisation', 'removeOrganisation', 'setCategories']) assert.ok(!STILL_HELD.includes(verb), verb);
    let held = true, release;
    const gate = new Promise(resolve => { release = resolve; });
    const runtime = { async browseControl() {
      if (during === 'reply') await gate;
      return new Response(new ReadableStream({ async start(controller) {
        if (during === 'decode') await gate;
        controller.enqueue(new TextEncoder().encode('{"entries":[{"name":"synthetic"}],"revision":null}'));
        controller.close();
      } }));
    } };
    const vaults = { workPlace: async () => ({ ...PLACE, epoch: 7 }), recordPlace: async () => ({ ...PLACE, epoch: 7, members: MEMBERS }), stillHeld: (id, epoch) => id === 'a' && epoch === 7 && held };
    const authority = createTaskAuthority({ runtime, vaults });
    const pending = authority.organisations('a');
    await new Promise(resolve => setImmediate(resolve));
    held = false; release();
    await assert.rejects(pending, /not open/);
    assert.deepEqual(await authority.saveOrganisation('a', ENTRY, null), { entries: [{ name: 'synthetic' }], revision: null });
  });
}

test('the preload exposes the four verbs, and the tick is still not one of the window\'s', async () => {
  const preload = fs.readFileSync(path.join(__dirname, '../archive-preload.cjs'), 'utf8');
  assert.match(preload, /'organisations', 'saveOrganisation', 'removeOrganisation', 'setCategories'/);
  const module = await tasks();
  const { channels } = installed(module, {}, () => {});
  for (const verb of ['organisations', 'saveOrganisation', 'removeOrganisation', 'setCategories']) assert.ok(channels.includes(`mediawell:task-${verb}`), verb);
  assert.ok(!channels.includes('mediawell:task-tick'));
});

test('selection reads withhold locked vaults and the CLI shares the grant check', async () => {
  const module = await tasks();
  const { vaults } = fixture();
  const saved = { id: '1'.repeat(16), type: 'selection', items: [{ path: ITEM }] };
  let locked = false, held = true, writes = 0;
  vaults.selectionLocked = async () => locked;
  vaults.stillHeld = () => held;
  const authority = module.createTaskAuthority({
    vaults,
    runtime: { async browseControl(_operation, { verb }) {
      if (verb !== 'organisations') writes++;
      return Response.json({ entries: [ENTRY, saved], revision: 'r'.repeat(64) });
    } },
  });
  assert.deepEqual((await authority.listSelections('a')).entries, [saved]);
  locked = true;
  assert.deepEqual((await authority.organisations('a')).entries, [ENTRY]);
  await assert.rejects(authority.listSelections('a'), /locked/);
  await assert.rejects(authority.saveOrganisation('a', saved, null), /locked/);
  await assert.rejects(authority.removeOrganisation('a', saved.id, null), /locked/);
  locked = false;
  held = false;
  await assert.rejects(authority.listSelections('a'), /vault/i);
  await assert.rejects(authority.saveOrganisation('a', saved, null), /vault/i);
  assert.equal(writes, 0);
});
