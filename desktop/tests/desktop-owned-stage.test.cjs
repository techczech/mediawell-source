'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { createRequire } = require('node:module');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { runInNewContext } = require('node:vm');
const { ArchivePreferences, defaultPreferences } = require('../archive-preferences.cjs');
const { writeResearchExport } = require('../mediawell-research.cjs');

async function searchExport(destination) {
  // Load the actual main-process handler while taking the startup refusal path.
  const filename = require.resolve('../archive-main.cjs');
  const realRequire = createRequire(filename);
  const ignore = () => {};
  const electron = {
    app: { setName: ignore, enableSandbox: ignore, exit: ignore },
    dialog: { showSaveDialog: async () => ({ filePath: destination }) },
  };
  const runtime = {
    state: { status: 'ready' },
    request: async () => new Response('{"results":[1]}'),
  };
  return runInNewContext(await fs.readFile(filename, 'utf8') + '\nruntime = fixtureRuntime; saveExport;', {
    __dirname: path.dirname(filename),
    require: name => name === 'electron' ? electron : realRequire(name),
    process: { argv: ['--smoke-test'], env: {}, stdout: { write: ignore }, stderr: { write: ignore } },
    fixtureRuntime: runtime,
    Buffer,
  }, { filename });
}

const writers = [
  {
    name: 'settings migration', prefix: '.mediawell-migration-', publish: 'link', refusal: { code: 'EEXIST' },
    async fixture(support) {
      const { openMediaWellSettings } = await import('../mediawell-settings.mjs');
      const legacy = new ArchivePreferences(support);
      await fs.mkdir(legacy.directory, { mode: 0o700 });
      await fs.writeFile(legacy.filename, JSON.stringify(defaultPreferences()), { mode: 0o600 });
      return {
        destination: path.join(legacy.directory, 'settings.json'),
        earlier: legacy.filename,
        async save() {
          const store = await openMediaWellSettings({ support, version: 'test', watch: false });
          await store.close();
        },
      };
    },
  },
  {
    name: 'credential migration', prefix: '.credential-migration-', refusal: { code: 'EEXIST' },
    async fixture(support) {
      const { migrateEngineCredentials } = await import('../mediawell-credentials.mjs');
      const data = path.join(support, 'data');
      await fs.mkdir(data, { mode: 0o700 });
      const destination = path.join(data, 'private-desktop-config.json');
      // An empty legacy slot exercises the purge write without any credential.
      await fs.writeFile(destination, '{ "remote_token": "", "remote_consent": false }\n', { mode: 0o600 });
      return { destination, earlier: destination, save: () => migrateEngineCredentials(support) };
    },
  },
  {
    name: 'preferences', prefix: '.preferences-', refusal: /Preferences could not be saved/,
    async fixture(support) {
      const prefs = new ArchivePreferences(support);
      const earlier = defaultPreferences();
      await prefs.save(earlier);
      const next = { ...earlier, prefs: { ...earlier.prefs, dark: true } };
      return { destination: prefs.filename, earlier: prefs.filename, save: () => prefs.save(next) };
    },
  },
  {
    name: 'search export', prefix: '.archive-search-export-', refusal: /The export could not be saved/,
    async fixture(support) {
      const destination = path.join(support, 'search.json');
      await fs.writeFile(destination, '{ "results": [] }\n');
      return { destination, earlier: destination, save: await searchExport(destination) };
    },
  },
  {
    name: 'research export', prefix: '.mediawell-research-', publish: 'link', refusal: { code: 'EEXIST' },
    async fixture(support) {
      const destination = path.join(support, 'research.md');
      await fs.writeFile(destination, '# Earlier generated research\n');
      return {
        destination, earlier: destination,
        save: () => writeResearchExport(destination, 'generated-result', { markdown: '# New generated research\n' }),
      };
    },
  },
];

async function fixture(t, writer) {
  const support = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'desktop-stage-')));
  t.after(() => fs.rm(support, { recursive: true, force: true }));
  return writer.fixture(support);
}

for (const writer of writers) {
  test(`${writer.name} preserves another writer's stage when its exclusive create is refused`, async t => {
    const { earlier, save } = await fixture(t, writer);
    const previous = await fs.readFile(earlier);
    const stageContents = Buffer.from('another generated stage');
    const { open, writeFile } = fs;
    let occupied;
    async function occupy(filename) {
      if (!path.basename(filename).startsWith(writer.prefix)) return;
      await writeFile(filename, stageContents, { mode: 0o600, flag: 'wx' });
      occupied = filename;
    }
    t.mock.method(fs, 'open', async (filename, flags, mode) => {
      if (flags === 'wx') await occupy(filename);
      return open(filename, flags, mode);
    });
    t.mock.method(fs, 'writeFile', async (filename, data, options) => {
      if (options?.flag === 'wx') await occupy(filename);
      return writeFile(filename, data, options);
    });

    await assert.rejects(save(), writer.refusal);
    assert.ok((await fs.readFile(earlier)).equals(previous), 'the earlier file changed after refusal');
    assert.ok(occupied, 'the writer did not attempt to acquire the occupied stage');
    const kept = await fs.readFile(occupied).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    assert.ok(kept?.equals(stageContents), 'the refused writer removed or changed a stage another writer owns');
  });
}

for (const writer of writers) {
  test(`${writer.name} removes its own stage when publishing fails`, async t => {
    const { destination, earlier, save } = await fixture(t, writer);
    let previous = await fs.readFile(earlier);
    const publish = writer.publish ?? 'rename';
    const commit = fs[publish];
    let staged;
    t.mock.method(fs, publish, async (from, to) => {
      if (to !== destination) return commit(from, to);
      staged = { filename: from, stat: await fs.stat(from) };
      if (earlier !== destination) {
        // Settings only seeds a missing file. Model a competing seed that
        // completes between the initial missing-file check and this link.
        previous = Buffer.concat([Buffer.from(' \n'), await fs.readFile(from)]);
        await fs.writeFile(destination, previous, { mode: 0o600, flag: 'wx' });
      }
      throw Object.assign(new Error('generated publish failure'), { code: 'EIO' });
    });

    const failure = writer.refusal instanceof RegExp ? writer.refusal : { code: 'EIO' };
    await assert.rejects(save(), failure);
    assert.ok(staged?.stat.isFile(), 'the writer did not publish a real stage file');
    assert.equal(staged.stat.mode & 0o777, 0o600, 'the stage permissions are not private');
    assert.equal(path.dirname(staged.filename), path.dirname(destination));
    assert.ok(path.basename(staged.filename).startsWith(writer.prefix));
    assert.ok((await fs.readFile(destination)).equals(previous), 'publishing failure changed the earlier destination bytes');
    await assert.rejects(fs.lstat(staged.filename), { code: 'ENOENT' }, 'the writer left its own stage behind');
  });
}

test('the vault writer preserves a pre-existing stage if exclusive creation refuses it', async t => {
  const support = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'vault-stage-')));
  t.after(() => fs.rm(support, { recursive: true, force: true }));
  const { registerKeptVault, keptVaultExists } = await import('../mediawell-vaults.mjs');
  const folder = path.join(support, 'files');
  const record = path.join(support, 'record');
  const store = path.join(support, 'vaults/vaults.json');
  for (const dir of [folder, record]) await fs.mkdir(dir, { mode: 0o700 });
  const register = (id, name) => registerKeptVault(support, { id, name, folder, record, volumeOf: async () => null });
  await register('a'.repeat(32), 'Generated earlier vault');
  const previous = await fs.readFile(store);
  const contents = 'another generated stage';
  const open = fs.open;
  let occupied;
  const fault = t.mock.method(fs, 'open', async (file, flags, mode) => {
    if (flags === 'wx' && path.basename(file).startsWith('.vaults-')) {
      occupied = file;
      await fs.writeFile(file, contents, { mode: 0o600, flag: 'wx' });
    }
    return open(file, flags, mode);
  });
  try {
    await assert.rejects(register('b'.repeat(32), 'Generated later vault'), /vault could not be saved/);
  } finally { fault.mock.restore(); }
  assert.ok(occupied);
  assert.deepEqual(await fs.readFile(store), previous);
  const kept = await fs.readFile(occupied, 'utf8').catch(error => error.code);
  assert.equal(kept, contents, 'the refused writer removed a stage another writer owns');
  await register('b'.repeat(32), 'Generated later vault');
  assert.equal(await keptVaultExists(support, 'b'.repeat(32)), true);
  assert.equal(await fs.readFile(occupied, 'utf8'), contents);
});

test('a vault writer that acquired its stage removes it when the commit fails', async t => {
  const support = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'vault-stage-')));
  t.after(() => fs.rm(support, { recursive: true, force: true }));
  const { registerKeptVault, keptVaultExists } = await import('../mediawell-vaults.mjs');
  const folder = path.join(support, 'files');
  const record = path.join(support, 'record');
  const store = path.join(support, 'vaults/vaults.json');
  for (const dir of [folder, record]) await fs.mkdir(dir, { mode: 0o700 });
  const register = (id, name) => registerKeptVault(support, { id, name, folder, record, volumeOf: async () => null });
  await register('c'.repeat(32), 'Generated earlier vault');
  const previous = await fs.readFile(store);
  let staged;
  const fault = t.mock.method(fs, 'rename', async from => {
    staged = from;
    throw Object.assign(new Error('generated rename failure'), { code: 'EIO' });
  });
  try {
    await assert.rejects(register('d'.repeat(32), 'Generated later vault'), /vault could not be saved/);
  } finally { fault.mock.restore(); }
  assert.ok(staged && path.basename(staged).startsWith('.vaults-'));
  assert.deepEqual(await fs.readFile(store), previous);
  assert.deepEqual((await fs.readdir(path.dirname(store))).filter(name => name.endsWith('.tmp')), [], 'the writer left its own stage behind');
  assert.equal(await keptVaultExists(support, 'd'.repeat(32)), false);
});
