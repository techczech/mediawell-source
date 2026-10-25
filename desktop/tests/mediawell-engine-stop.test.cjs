'use strict';
// Remove example over the real ArchiveRuntime when the engine cannot be proven stopped.
// The example is opened with the recorded fake engine (labelled); the stop judgement is
// the runtime's own, fed a literal process listing and a patched process.kill (EPERM).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { ArchiveRuntime, EngineGate } = require('../archive-runtime.cjs');
const { fixture, fakeEngine, settings, start, snapshot } = require('./fixtures/teaching-fakes.cjs');

test('Remove example deletes nothing, starts no engine and keeps tracking when the example engine cannot be stopped', async t => fixture(async support => {
  const { MESSAGES } = await import('../mediawell-teaching.mjs');
  const fake = fakeEngine(), visibility = settings();
  const opened = await start(support, fake.runtime, visibility);
  assert.equal((await opened.change({ action: 'open' })).project, 'example');
  const example = path.join(support, 'teaching/example');
  const before = await snapshot(example);

  const spawned = [];
  const runtime = new ArchiveRuntime({ resources: path.join(support, 'resources'), support, version: '0.3.0-alpha.1',
    spawnProcess: (...args) => { spawned.push(args); throw new Error('no engine may start'); },
    processList: async () => ' 4301  4301 S\n', settleMs: 100 });
  runtime.identity = {};
  runtime.state = { status: 'ready', phase: 'ready' };
  runtime.project = { data: path.join(example, 'data'), importRoot: path.join(example, 'inputs') };
  runtime.request = (route, options) => fake.runtime.request(route, options);
  const engine = new EventEmitter();
  engine.pid = 4301; engine.exitCode = null; engine.signalCode = null;
  runtime.engine = engine; runtime.children.add(engine);
  const kill = process.kill;
  process.kill = (pid, signal) => { if (pid === -4301) { const error = new Error('EPERM'); error.code = 'EPERM'; throw error; } return kill.call(process, pid, signal); };
  t.after(() => { process.kill = kill; });
  assert.ok(runtime.gate instanceof EngineGate);

  const teaching = await start(support, runtime, visibility);
  await assert.rejects(teaching.change({ action: 'remove' }), error => error.message === MESSAGES.engineStop);
  assert.deepEqual(await snapshot(example), before, 'the example folder is byte-identical');
  assert.deepEqual(runtime.project, { data: path.join(example, 'data'), importRoot: path.join(example, 'inputs') }, 'still pointed at the running example');
  assert.deepEqual(spawned, [], 'no second engine');
  assert.ok(runtime.children.has(engine) && runtime.engine === engine, 'the engine stays tracked');
  const state = await teaching.state();
  assert.equal(state.example, 'open');
  // Once the group is proven gone, the runtime stops tracking it and may switch again.
  runtime.processList = async () => ' 4301  4301 Z\n';
  await runtime.stopEngine();
  assert.equal(runtime.children.size, 0);
}));
