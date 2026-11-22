'use strict';
// The hidden harness launcher against real, controlled Node processes: one that ignores
// SIGTERM, one that floods output, one that cannot start, and one that reports an engine
// group of its own plus a pid it does not own (which must never be signalled).
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { launchBounded } = require('../tools/smoke-launch.cjs');

const env = { PATH: '/usr/bin:/bin' };
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } };
const node = script => [process.execPath, ['-e', script]];

test('a process that ignores SIGTERM is killed after the grace and the launch settles', async () => {
  const [exe, args] = node("process.on('SIGTERM',()=>{});console.log('ARCHIVE_SMOKE_STAGE up');setInterval(()=>{},1000)");
  // Allow the child to finish starting under the full suite's parallel load.
  const run = await launchBounded(exe, args, { env, timeout: 5000, killGrace: 300, closeGrace: 500 });
  assert.equal(run.failure, 'timeout');
  assert.equal(run.signal, 'SIGKILL');
  assert.deepEqual(run.stages, ['up']);
  assert.equal(alive(run.pid), false);
});

test('an output flood is stopped at the limit', async () => {
  const [exe, args] = node("const s='x'.repeat(65536);setInterval(()=>process.stdout.write(s),1)");
  const run = await launchBounded(exe, args, { env, timeout: 30_000, killGrace: 300, closeGrace: 500, maxOutput: 1024 * 1024 });
  assert.equal(run.failure, 'output');
  assert.equal(alive(run.pid), false);
});

test('a launch failure settles without a result', async () => {
  const run = await launchBounded('/nonexistent/MediaWell', [], { env, timeout: 1000 });
  assert.equal(run.failure, 'launch');
  assert.equal(run.result, null);
});

test('a normal run keeps the result and stages', async () => {
  const [exe, args] = node("console.log('ARCHIVE_SMOKE_STAGE a');console.log('ARCHIVE_SMOKE_RESULT {\"ok\":true}')");
  const run = await launchBounded(exe, args, { env, timeout: 10_000 });
  assert.equal(run.failure, null);
  assert.equal(run.code, 0);
  assert.deepEqual(run.result, { ok: true });
});

test('on timeout only the reported engine group the app owns is killed; a foreign reported pid is not', async () => {
  // The "app" starts a detached engine (its own group) and reports it, and also reports
  // the test runner's pid, which it does not own. Both the app and engine ignore SIGTERM.
  const script = `process.on('SIGTERM',()=>{});
const engine=require('node:child_process').spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],{detached:true,stdio:'ignore'});
console.log('ARCHIVE_SMOKE_PID '+engine.pid);console.log('ARCHIVE_SMOKE_PID ${process.pid}');setInterval(()=>{},1000)`;
  const run = await launchBounded(process.execPath, ['-e', script], { env, timeout: 800, killGrace: 300, closeGrace: 500 });
  const engine = run.owned.find(pid => pid !== process.pid);
  try {
    assert.equal(run.failure, 'timeout');
    assert.deepEqual(run.killed, [engine], 'only the owned engine group was signalled');
    assert.ok(alive(process.pid));
    for (let n = 0; n < 50 && alive(engine); n++) await new Promise(r => setTimeout(r, 20));
    assert.equal(alive(engine), false);
    assert.equal(alive(run.pid), false);
  } finally { if (engine && alive(engine)) execFileSync('/bin/kill', ['-9', String(engine)]); }
});
