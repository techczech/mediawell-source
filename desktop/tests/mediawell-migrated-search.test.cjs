'use strict';
// My library after migration: its sources sit in the vault's own index and its registered folder is
// empty. Made-up data, the real tasks.find and the real engine route, with no model.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '../..');
const PYTHON = path.join(ROOT, '.venv/bin/python');
const FIXTURE = path.join(ROOT, 'tests/fixture_migrated_search.py');
const VAULT = 'a'.repeat(32);

test('a migrated recording is found, and one outside the vault is not', async t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mediawell-migrated-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const folder = path.join(base, 'vaults/kept', VAULT), record = path.join(base, 'vaults/records', VAULT);
  fs.mkdirSync(folder, { recursive: true });
  fs.mkdirSync(record, { recursive: true });
  const made = spawnSync(PYTHON, [FIXTURE, 'make', base], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
  const where = location => { const seen = fs.statSync(location, { bigint: true }); return { path: location, device: String(seen.dev), inode: String(seen.ino) }; };
  const runtime = { state: { status: 'ready' }, async browseControl(operation, body) {
    assert.equal(operation, 'find');
    const engine = spawnSync(PYTHON, [FIXTURE, 'find', base], { input: JSON.stringify(body), encoding: 'utf8' });
    assert.equal(engine.status, 0, engine.stderr);
    const { status, body: answer } = JSON.parse(engine.stdout.trim().split('\n').at(-1));
    return Response.json(answer, { status });
  } };
  const vaults = { workPlace: async () => ({ epoch: 1, record: where(record), folders: [{ id: '1'.repeat(32), ...where(folder) }] }), stillHeld: () => true, opened: () => [] };
  const { createTaskAuthority } = await import('../mediawell-tasks.mjs');
  const authority = createTaskAuthority({ runtime, vaults });
  const found = await authority.find([VAULT], { query: 'words' });
  assert.deepEqual(found.hits.map(hit => hit.id), ['p-kept']);
  assert.equal(found.hits[0].vault_id, VAULT);
  fs.writeFileSync(path.join(base, 'vaults/indexes', VAULT, 'imports/talk.mp3'), 'changed audio');
  assert.deepEqual((await authority.find([VAULT], { query: 'words' })).hits, [], 'a changed source does not come back');
});
