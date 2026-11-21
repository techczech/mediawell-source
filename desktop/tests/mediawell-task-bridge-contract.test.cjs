'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { runInNewContext } = require('node:vm');
const contract = require('../mediawell-task-bridge-contract.json');
const { TASK_BRIDGE } = require('../archive-smoke.cjs');

const root = path.resolve(__dirname, '../..');

function assertVerbs(layer, actual, expected) {
  const names = new Set(actual);
  const wanted = new Set(expected);
  const missing = expected.filter(name => !names.has(name));
  const extra = actual.filter(name => !wanted.has(name));
  assert.deepEqual({ missing, extra }, { missing: [], extra: [] }, layer);
}

test('task bridge surfaces and their two policies match the contract', async () => {
  const entries = Object.entries(contract);
  for (const [verb, entry] of entries) {
    assert.ok(['shared', 'engine', 'bridge'].includes(entry.surface), `Contract: invalid surface for ${verb}`);
    assert.equal(typeof entry.lockFree, 'boolean', `Contract: classify lockFree for ${verb}`);
    assert.equal(typeof entry.grantRecheck, 'boolean', `Contract: classify grantRecheck for ${verb}`);
  }
  const engineVerbs = entries.filter(([, entry]) => entry.surface !== 'bridge').map(([verb]) => verb);
  const bridgeVerbs = entries.filter(([, entry]) => entry.surface !== 'engine').map(([verb]) => verb);
  const lockFree = entries.filter(([, entry]) => entry.lockFree).map(([verb]) => verb);
  const grantRecheck = entries.filter(([, entry]) => entry.grantRecheck).map(([verb]) => verb);

  const engine = JSON.parse(execFileSync(path.join(root, '.build/engine-tests/bin/python'), ['-B', '-c', [
    'import json',
    'from rag_worker.task_runner import VERBS, READ_ONLY_VERBS',
    'print(json.dumps({"verbs": sorted(VERBS), "lockFree": sorted(READ_ONLY_VERBS)}))',
  ].join('\n')], { cwd: root, encoding: 'utf8', timeout: 30_000 }));
  const { createTaskAuthority, installTaskIpc, STILL_HELD } = await import('../mediawell-tasks.mjs');
  const authority = createTaskAuthority({});
  const channels = [];
  const prefix = 'mediawell:task-';
  installTaskIpc({
    authority, validateMain() {},
    ipcMain: { handle(channel) {
      assert.ok(channel.startsWith(prefix), `Main IPC: unexpected channel ${channel}`);
      channels.push(channel.slice(prefix.length));
    } },
  });
  for (const verb of channels) assert.equal(typeof authority[verb], 'function', `Main IPC: missing handler for ${verb}`);

  let tasks;
  runInNewContext(readFileSync(require.resolve('../archive-preload.cjs'), 'utf8'), {
    process: { argv: [] },
    require(name) {
      assert.equal(name, 'electron');
      return {
        contextBridge: { exposeInMainWorld(key, bridge) { if (key === 'archiveDesktop') tasks = bridge.tasks; } },
        ipcRenderer: {},
      };
    },
  });
  assert.ok(tasks, 'Preload: archiveDesktop.tasks is missing');

  assertVerbs('Engine VERBS', engine.verbs, engineVerbs);
  assertVerbs('Engine READ_ONLY_VERBS', engine.lockFree, lockFree);
  assertVerbs('Main IPC', channels, bridgeVerbs);
  assertVerbs('Main STILL_HELD', STILL_HELD, grantRecheck);
  assertVerbs('Preload archiveDesktop.tasks', Object.keys(tasks), bridgeVerbs);
  assert.ok(TASK_BRIDGE, 'Packaged readiness: expected task verbs are missing');
  assertVerbs('Packaged readiness', TASK_BRIDGE, Object.keys(tasks));
});
