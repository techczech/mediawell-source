'use strict';
// Hook-level folder gallery scenarios with every engine channel under manual control (see
// web/src/mediawell-browse-controller.test.tsx). Hidden window; never shown. Each check prints its
// own line; a failed assertion exits non-zero after all checks have run, so one run lists every defect.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '../..');
const scratch = process.env.MEDIAWELL_CONTROLLER_ROOT;
if (!scratch || !scratch.startsWith(path.join(root, '.build/repairs/'))) throw new Error('Isolated project scratch required.');
app.setPath('userData', path.join(scratch, 'profile'));
app.setPath('sessionData', path.join(scratch, 'profile'));
app.enableSandbox();
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const results = [];
const ID = 'a'.repeat(32);

app.whenReady().then(async () => {
  app.dock?.hide();
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.on('console-message', details => { if (details.level === 'error') console.error('renderer:', details.message); });
  await win.loadFile(path.join(scratch, 'index.html'));
  const js = source => win.webContents.executeJavaScript(source);
  for (let i = 0; i < 100 && !(await js('!!window.ready')); i++) await delay(20);
  const check = async (name, scenario, assertion) => {
    let value;
    try { value = await js(`window.scenarios.${scenario}`); assertion(value); results.push({ name, ok: true, value }); console.log('PASS', name, JSON.stringify(value)); }
    catch (error) { results.push({ name, ok: false }); console.log('FAIL', name, JSON.stringify(value ?? null), '::', String(error.message).split('\n')[0]); }
  };

  await check('SPEC-1 a completed non-empty inventory ends the pump (no list request after complete)', 'terminal()', v => {
    assert.equal(v.after, v.atComplete, `${v.after - v.atComplete} list requests after complete`);
    assert.ok(v.after <= 2, 'two pages, no more');
    assert.equal(v.label, '3 items');
  });
  await check('SPEC-1 a running scan is still polled; the pump ends when it completes', 'running()', v => {
    assert.ok(v.whileRunning >= 3, 'polled while running: ' + v.whileRunning);
    assert.equal(v.after, v.atComplete, `${v.after - v.atComplete} list requests after complete`);
  });
  await check('SPEC-1 a stopped scan with nothing more to read ends the pump', 'stopped()', v => assert.ok(v.calls <= 2, 'calls ' + v.calls));
  await check('SPEC-2 finished discovery with pages left is not an exact total; bytes come from engine state', 'incomplete()', v => {
    assert.notEqual(v.label, '1 items');
    assert.match(v.label, /1 of 5 loaded/);
    assert.match(v.filtered, /1 of 1 loaded \(5 found\)/);
    assert.equal(v.found, 5);
    assert.equal(v.foundBytes, 5000, 'bytes refreshed from engine state, not the opening snapshot');
  });
  for (const channel of ['page', 'state', 'stop', 'resume']) {
    await check(`SPEC-3 a late ${channel} reply cannot clear a newer revocation`, `late('${channel}')`, v => {
      assert.equal(v.disconnected, true, 'still disconnected after the late reply');
    });
  }
  await check('SPEC-3 superseded requests are aborted', 'superseded()', v => {
    assert.equal(v.signalPresent, true, 'request carries an abort signal');
    assert.equal(v.aborted, true, 'older request aborted by the newer verdict');
    assert.equal(v.disconnected, true);
  });
  await check('SPEC-5 unmount aborts outstanding work and closes the grants it owns', 'unmount()', v => {
    assert.deepEqual(v.closedWhileMounted, [], 'nothing closed while the page is mounted (retained across view switches)');
    assert.deepEqual(v.closed, [ID]);
    assert.equal(v.signalPresent, true);
    assert.equal(v.aborted, true);
  });
  await check('SPEC-5 a grant that arrives after its owner is gone is closed', 'lateGrant()', v => assert.deepEqual(v.closed, [ID]));
  await check('SPEC-5 page hide closes the owned grants', 'pagehide()', v => assert.deepEqual(v.closed, [ID]));
  await check('SPEC-7 refusal text is fixed and sanitised, the collection stays, a cancel changes nothing', 'refusal()', v => {
    assert.equal(v.refused.error, 'Close a browsed folder before opening another.');
    assert.equal(v.refused.held, 2);
    assert.equal(v.cancelled.error, '');
    assert.equal(v.cancelled.held, 2);
  });
  await check('R1 failed availability withdraws stale connected certainty', 'rootFailure()', v => {
    assert.equal(v.during.root, 'unknown'); assert.equal(v.after.root, 'unknown');
  });
  await check('R2 state revocation is applied while availability remains pending', 'stateFailureHeldRoot()', v => {
    assert.equal(v.during.disconnected, true); assert.equal(v.after.disconnected, true);
  });
  await check('R2 root revocation is applied while state remains pending', 'rootFailure(true, true)', v => {
    assert.equal(v.during.disconnected, true); assert.equal(v.after.disconnected, true);
  });
  await check('SPEC-A general status failure preserves the fresh checked root answer', 'statusFailureKeepsRootAnswer()', v => {
    assert.equal(v.root, 'unavailable'); assert.ok(v.failure);
  });
  const failed = results.filter(r => !r.ok);
  console.log(`MEDIAWELL_CONTROLLER ${results.length - failed.length}/${results.length} passed`);
  win.destroy();
  app.exit(failed.length ? 1 : 0);
}).catch(error => { console.error(error.stack); app.exit(1); });
