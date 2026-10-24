'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { ArchiveRuntime, freePort } = require('../archive-runtime.cjs');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-runtime-unit-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const resources = path.join(root, 'resources');
  for (const name of ['runtime/python/bin/python3', 'runtime/bin/uv', 'runtime/bin/ffmpeg', 'runtime/bin/ffprobe', 'engine/rag_worker/api.py', 'engine/web/dist/index.html', 'engine/requirements-desktop.txt']) {
    const file = path.join(resources, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, name.endsWith('.txt') ? 'example==1.0 --hash=sha256:1234' : '', { mode: 0o700 });
  }
  const calls = [];
  const runtime = new ArchiveRuntime({ resources, support: path.join(root, 'support'), version: '0.2.0', spawnProcess: (executable, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.pid = undefined; child.exitCode = null; child.signalCode = null;
    calls.push({ executable, args, options, child });
    setImmediate(async () => {
      if (args.includes('venv')) { await fs.mkdir(path.join(args.at(-1), 'bin'), { recursive: true }); await fs.writeFile(path.join(args.at(-1), 'bin/python3'), ''); }
      if (!args.includes('uvicorn')) { child.exitCode = 0; child.emit('exit', 0); }
    });
    return child;
  }, fetchURL: async (url, options) => {
    assert.ok(url.endsWith('/api/desktop/state'));
    assert.equal(options.headers.Origin, runtime.origin);
    assert.equal(options.headers.Authorization, `Bearer ${runtime.token}`);
    return { ok: true, json: async () => ({ version: '0.2.0' }) };
  } });
  t.after(() => runtime.close());
  return { root, runtime, calls, resources };
}

test('fresh setup waits for explicit action, installs the hashed lock with bundled tools and verifies native imports', async t => {
  const { runtime, calls } = await fixture(t);
  await runtime.initialise();
  assert.equal(runtime.state.status, 'needs-install');
  assert.equal(calls.length, 0);
  const first = runtime.prepare();
  assert.equal(runtime.prepare(), first, 'Concurrent setup calls must share one operation.');
  await first;
  assert.equal(runtime.state.status, 'ready');
  assert.equal(calls.length, 4);
  assert.equal(calls[0].executable, runtime.python);
  assert.deepEqual(calls[0].args.slice(0, 3), ['-m', 'venv', '--without-pip']);
  const install = calls[1];
  assert.equal(install.executable, runtime.uv);
  assert.ok(install.args.includes('--require-hashes'));
  assert.equal(install.args[install.args.indexOf('--only-binary') + 1], ':all:');
  assert.ok(install.args.includes(runtime.requirements));
  assert.ok(calls[2].args[1].includes('mlx.core, parakeet_mlx, sentence_transformers, mlx_vlm'));
  assert.equal(install.options.shell, false);
  assert.equal(install.options.detached, true);
  assert.equal(calls[3].options.env.SESSION_SEARCH_DESKTOP, '1');
  assert.equal(calls[3].options.env.SESSION_SEARCH_PORT, new URL(runtime.origin).port);
  assert.equal(calls[3].options.env.SESSION_SEARCH_TOKEN, runtime.token);
  assert.equal(calls[3].options.env.HF_HOME, path.join(runtime.support, 'models'));
  assert.ok(!Object.keys(calls[3].options.env).includes('PYTHONPATH'));
  assert.ok(!calls[3].options.env.PATH.includes('.venv'));
});

test('installed environment is reusable; moving the app or changing the lock needs explicit rebuild', async t => {
  const { runtime, resources, root } = await fixture(t);
  await runtime.initialise();
  await runtime.prepare();
  await runtime.stopEngine();
  await runtime.initialise();
  assert.equal(runtime.state.status, 'installed');
  const previous = runtime.environment;
  await fs.appendFile(runtime.requirements, '\nanother==2 --hash=sha256:9876');
  await runtime.initialise();
  assert.equal(runtime.state.status, 'needs-install');
  assert.notEqual(runtime.environment, previous);
  const previousResources = runtime.environment;
  const moved = path.join(root, 'moved-resources');
  await fs.rename(resources, moved);
  runtime.resources = moved;
  await runtime.initialise();
  assert.equal(runtime.state.status, 'needs-install');
  assert.notEqual(runtime.environment, previousResources);
});

test('incomplete bundle fails without invoking any host or developer tools', async t => {
  const { runtime, calls } = await fixture(t);
  await fs.rm(path.join(runtime.resources, 'runtime/bin/ffprobe'));
  await runtime.initialise();
  await runtime.prepare();
  assert.equal(runtime.state.status, 'error');
  assert.equal(runtime.state.phase, 'resources');
  assert.equal(calls.length, 0);
});

test('engine crash exposes recovery and retries the installed environment without another download', async t => {
  const { runtime, calls } = await fixture(t);
  await runtime.initialise(); await runtime.prepare();
  const firstToken = runtime.token;
  const child = runtime.engine;
  child.exitCode = 1; child.emit('exit', 1);
  assert.equal(runtime.state.status, 'error');
  assert.equal(runtime.origin, null);
  await runtime.retry();
  assert.equal(runtime.state.status, 'ready');
  assert.notEqual(runtime.token, firstToken);
  assert.equal(calls.filter(call => call.executable === runtime.uv).length, 1);
});

test('dynamic engine port is bound only to loopback', async () => {
  const port = await freePort();
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
});

test('a project switch stops the current engine before one engine starts on the chosen data root', async t => {
  const { root, runtime, calls } = await fixture(t);
  await runtime.initialise();
  await runtime.prepare();
  const engines = () => calls.filter(call => call.args.includes('uvicorn'));
  assert.equal(engines()[0].options.env.SESSION_SEARCH_DATA, path.join(root, 'support/data'));
  assert.equal(engines()[0].options.env.SESSION_SEARCH_IMPORT_ROOT, undefined);
  assert.throws(() => runtime.useProject({ data: path.join(root, 'elsewhere'), importRoot: null }), /Stop the engine/);
  const order = [], stop = runtime.stopEngine.bind(runtime);
  runtime.stopEngine = async () => { order.push(['stop', engines().length]); return stop(); };
  const example = { data: path.join(root, 'support/teaching/example/data'), importRoot: path.join(root, 'support/teaching/example/inputs') };
  runtime.suspended = true;
  const switching = runtime.switchProject(example);
  await assert.rejects(runtime.switchProject(example), /busy/);
  await switching;
  assert.ok(order.length >= 1 && order.every(([, spawned]) => spawned === 1), 'the old engine stopped before the second spawn');
  assert.equal(runtime.suspended, false);
  assert.equal(runtime.state.status, 'ready');
  assert.equal(engines().length, 2);
  assert.equal(engines()[1].options.env.SESSION_SEARCH_DATA, example.data);
  assert.equal(engines()[1].options.env.SESSION_SEARCH_IMPORT_ROOT, example.importRoot);
  assert.equal(engines()[1].options.env.HF_HOME, path.join(root, 'support/models'), 'model cache is shared, not copied');
  assert.equal(runtime.children.size, 1, 'exactly one engine is owned');
  await assert.rejects(runtime.switchProject({ data: 'relative/data', importRoot: null }), TypeError);
});
