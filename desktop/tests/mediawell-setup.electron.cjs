'use strict';
// Runs inside Electron, hidden, against the synthetic fixture bundle (web/src/mediawell-setup.test.tsx).
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '../..');
const scratch = process.env.MEDIAWELL_SETUP_TEST_ROOT;
if (!scratch || !scratch.startsWith(path.join(root, '.build/mw-setup-'))) throw new Error('Isolated project scratch required.');
app.setPath('userData', path.join(scratch, 'profile'));
app.setPath('sessionData', path.join(scratch, 'profile'));
app.enableSandbox();
let window, server;
const passed = [];
const shots = [];
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check, name = 'condition', limit = 7000) {
  const until = Date.now() + limit;
  while (Date.now() < until) { if (await check()) return; await delay(40); }
  throw new Error('Timed out waiting for ' + name);
}
app.whenReady().then(async () => {
  app.dock?.hide();
  server = http.createServer(async (req, res) => {
    const file = req.url.split('?')[0].slice(1) || 'index.html';
    if (!['index.html', 'fixture.js', 'fixture.css'].includes(file)) { res.writeHead(404).end(); return; }
    const type = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html';
    res.writeHead(200, { 'Content-Type': type }); res.end(await fs.readFile(path.join(scratch, file)));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  window = new BrowserWindow({ width: 1440, height: 960, show: false, webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true, backgroundThrottling: false } });
  const errors = [];
  window.webContents.on('console-message', details => { if (details.level === 'error') errors.push(details.message); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const js = source => window.webContents.executeJavaScript(source).catch(error => { throw new Error(error.message + ' in: ' + String(source).slice(0, 160)); });
  const fx = expression => js(`window.setupFixture.${expression}`);
  const panel = () => js(`document.querySelector('aside.mw-setup')?.innerText || ''`);
  const has = async text => (await panel()).includes(text);
  const waitText = (text, limit) => waitFor(() => has(text), `panel text "${text}"`, limit).catch(async error => { throw new Error(error.message + '\n--- panel ---\n' + (await panel()).slice(0, 1800)); });
  const buttons = () => js(`[...document.querySelectorAll('aside.mw-setup button')].map(b => b.textContent.trim() + (b.disabled ? '#disabled' : ''))`);
  const press = async label => {
    const done = await js(`(() => { const b = [...document.querySelectorAll('aside.mw-setup button')].find(b => b.textContent.trim().includes(${JSON.stringify(label)}) && !b.disabled); if (!b) return false; b.click(); return true; })()`);
    assert(done, `button "${label}" not found or disabled; have ${JSON.stringify(await buttons())}`);
    await delay(60);
  };
  const disabled = label => js(`(() => { const b = [...document.querySelectorAll('aside.mw-setup button')].find(b => b.textContent.trim().includes(${JSON.stringify(label)})); return b ? b.disabled : null; })()`);
  const calls = async name => (await fx('fx.calls.slice()')).filter(call => call === name).length;
  const capture = async name => { await delay(200); await fs.writeFile(path.join(root, '.build/mediawell-setup-views', name + '.png'), (await window.webContents.capturePage()).toPNG()); shots.push(name); };
  const load = async query => { await window.loadURL(base + '/' + query);
    // Browse is now the opening view; these retained journeys start from the Library view.
    await waitFor(() => js(`!!document.querySelector('nav[aria-label="Workspace views"] button:nth-child(2)')`), 'workspace views');
    await js(`document.querySelector('nav[aria-label="Workspace views"] button:nth-child(2)').click()`);
    await waitFor(() => js(`document.querySelectorAll('.recording-row').length === 2`), 'library rows');
    await waitFor(() => fx('fx.desktopReads > 0'), 'initial model readiness');
    await delay(120);
    assert.equal(await js(`!!document.querySelector('.modal')`), false, 'missing models must not force a dialog before the Library'); };
  const openByCommand = async () => { await fx(`command('desktop-processing-setup')`); await waitFor(() => js(`!!document.querySelector('aside.mw-setup')`), 'setup panel'); };
  const closeLater = async () => { await press('Later'); await waitFor(() => js(`!document.querySelector('aside.mw-setup')`), 'panel closed'); };
  const allAcknowledge = () => js(`document.querySelectorAll('.mw-setup-ack input:not(:checked)').forEach(i => i.click())`).then(() => delay(80));
  const trigger = () => js(`document.querySelector('[data-setup-trigger]').textContent.trim()`);

  // ---- 1. entry, library stays usable, rehydrate, subscription hygiene ----------------------
  await load('');
  assert.equal(await js('typeof require'), 'undefined');
  assert.equal(await js(`!!document.querySelector('aside.mw-setup')`), false, 'no forced panel on first run');
  assert.equal(await fx('fx.listeners.size'), 1);
  await fx(`command('desktop-models')`);
  await waitFor(() => js(`!!document.querySelector('.modal')`), 'explicit Models action still opens');
  await js(`document.querySelector('.modal [aria-label="Close dialog"]').click()`);
  await waitFor(() => js(`!document.querySelector('.modal')`), 'explicit Models dialog closes');
  await openByCommand();
  await waitFor(() => js(`document.activeElement?.textContent === 'Processing setup'`), 'heading focus');
  assert.equal(await js(`document.querySelector('aside.mw-setup').getAttribute('aria-label')`), 'Processing setup');
  const libraryBox = await js(`(() => { const r = document.querySelector('.mw-library-table').getBoundingClientRect(); return [r.width, document.querySelectorAll('.recording-row').length]; })()`);
  assert(libraryBox[0] > 300 && libraryBox[1] === 2, 'Library stays visible and usable beside the panel');
  assert.equal(await js(`getComputedStyle(document.querySelector('.mw-evidence')).display`), 'none');
  await waitText('Runs on: Your Ollama server');
  const text = await panel();
  assert((text.match(/Runs on: This Mac/g) || []).length === 2);
  assert.equal(await js(`[...document.querySelectorAll('.mw-setup-choose input')].map(i => i.checked).join()`), 'true,true,false');
  assert(!text.includes('Prepare packages'), 'no plan before a check');
  await capture('01-choose-beside-library');
  await closeLater();
  assert.equal(await js(`document.activeElement?.hasAttribute('data-setup-trigger')`), true, 'focus returns to the entry');
  for (let i = 0; i < 3; i++) { await js(`document.querySelector('[data-setup-trigger]').click()`); await waitFor(() => js(`!!document.querySelector('aside.mw-setup')`)); await closeLater(); }
  assert.equal(await fx('fx.listeners.size'), 1, 'open/close never adds listeners');
  passed.push('registered command and Library button open a beside-Library panel; Library stays visible; focus moves in and back; one subscription survives open/close cycles');

  // ---- 2. check, unknown values, acknowledgement ------------------------------------------
  await openByCommand();
  await js(`(() => { const b = [...document.querySelectorAll('aside.mw-setup button')].find(b => b.textContent.includes('Check what is needed')); b.click(); b.click(); })()`);
  await waitFor(() => js(`!!document.querySelector('.mw-setup-review')`), 'review');
  assert.equal(await calls('inspect'), 1, 'double click sends one inspect');
  assert.deepEqual(await fx('fx.args[0][0]'), ['embedding', 'transcription']);
  let review = await panel();
  assert(review.includes('Will run on this Mac'), 'review describes the destination before preparation');
  assert(!review.includes('Prepared on this Mac'), 'a pre-download review must not claim the packages are prepared');
  const packageDisclosure = () => js(`(() => { const p=document.querySelector('[aria-label="Packages in this plan"]'); const button=[...document.querySelectorAll('.mw-setup-review button')].find(b=>b.textContent==='Prepare packages'); return { tag:p?.tagName, open:p?.open, afterActions:!!p&&!!button&&!!(button.compareDocumentPosition(p)&Node.DOCUMENT_POSITION_FOLLOWING), rows:p?.querySelectorAll('li').length }; })()`);
  assert.deepEqual(await packageDisclosure(), {tag:'DETAILS',open:false,afterActions:true,rows:2}, 'package details start collapsed after the review actions');
  await js(`document.querySelector('[aria-label="Packages in this plan"] summary').click()`);
  assert.equal((await packageDisclosure()).open,true,'package names, versions and sizes remain inspectable');
  await js(`document.querySelector('[aria-label="Packages in this plan"] summary').click()`);

  for (const expected of ['Packages to download now', '412.3 MB', '412,345,678 bytes', 'Unknown (at least 700.0 MB is known)', '1.10 GB', '17.18 GB in total', 'Total memory is not a test', 'Models: a separate step', 'About 1.53 GB (catalogue estimate)', 'Licence not recorded in the plan', 'This step does not download model files', 'Nothing has been downloaded'])
    assert(review.includes(expected), 'review shows: ' + expected);
  assert(!/Extra installed space\s*0/.test(review), 'unknown installed size is never zero');
  assert.equal(await js(`document.querySelectorAll('.mw-setup-ack input').length`), 4);
  assert.equal(await disabled('Prepare packages'), true);
  assert((await panel()).includes('Confirm 4 more items above to continue'));
  await js(`document.querySelectorAll('.mw-setup-ack input')[0].click()`); await delay(60);
  assert.equal(await disabled('Prepare packages'), true, 'partial acknowledgement is not enough');
  await capture('02-review-unknown-values');
  passed.push('review separates exact package bytes from Unknown installed/peak space, labels model sizes approximate, shows memory as information, and holds Prepare until every uncertainty is acknowledged');

  // ---- 3. changed plan resets acknowledgement; unchanged keeps it -------------------------
  await allAcknowledge();
  await fx('fx.changeOnRecheck = true');
  await press('Check again');
  await waitText('The plan changed since you reviewed it');
  assert.equal(await js(`document.querySelectorAll('.mw-setup-ack input:checked').length`), 0, 'changed plan clears acknowledgement');
  assert.equal(await js(`document.querySelectorAll('.mw-setup-ack input').length`), 5);
  assert((await panel()).includes('A synthetic fact is not established.'), 'unknown code falls back to the backend detail');
  assert.equal(await disabled('Prepare packages'), true);
  await allAcknowledge();
  await fx('fx.stable = true');
  await press('Check again');
  await waitText('Checked again: nothing changed');
  assert.equal(await js(`document.querySelectorAll('.mw-setup-ack input:checked').length`), 5, 'an unchanged recheck keeps the acknowledgement');
  passed.push('a changed recheck clears acknowledgement and shows the new uncertainty; an unchanged recheck keeps it');

  // ---- 4. begin: exact acknowledgement, one call, real progress only ----------------------
  assert.equal(await disabled('Prepare packages'), false);
  await js(`(() => { const b = [...document.querySelectorAll('aside.mw-setup button')].find(b => b.textContent.includes('Prepare packages')); b.click(); b.click(); })()`);
  await waitFor(() => js(`!!document.querySelector('.mw-setup-job')`), 'job card');
  assert.equal(await calls('begin'), 1, 'double click begins once');
  const begun = await fx('fx.args.at(-1)');
  assert.match(begun[0], /^[a-f0-9]{32}$/); assert.match(begun[1], /^[a-f0-9]{64}$/);
  assert.deepEqual(begun[2], ['installed-size-unknown', 'memory-unqualified', 'model-manifest-unknown', 'peak-size-unknown', 'synthetic-new-uncertainty']);
  review = await panel();
  assert(review.includes('Downloading packages') && review.includes('1 of 2 packages verified') && review.includes('Preparation started'));
  assert(!review.includes('Prepared and verified') && !review.includes('What would you like to prepare?'), 'request acceptance is not completion');
  assert.equal(await trigger(), 'Processing · preparing');
  await capture('03-progress-downloading');
  // pause, close, reopen (rehydrate), resume
  await press('Pause'); await waitText('You paused this preparation');
  assert.deepEqual((await buttons()).filter(b => /Resume|Cancel preparation/.test(b)).length, 2);
  await closeLater();
  assert.equal(await calls('cancel'), 0, 'closing never cancels');
  await js(`document.querySelector('[data-setup-trigger]').click()`); await waitText('Paused');
  assert((await panel()).includes('1 of 2 packages verified'), 'reopen shows the job');
  await capture('04-progress-paused');
  await press('Resume'); await waitText('Downloading packages');
  await closeLater();
  assert.equal(await trigger(), 'Processing · preparing', 'a running job is visible while the panel is closed');
  assert.equal(await fx('fx.listeners.size'), 1);
  passed.push('Prepare sends the exact reviewed identity once; progress comes from pushed state; pause/close/reopen/resume keep the job; closing never cancels');

  // ---- 5. verified: explicit activation; refusals preserve the Library ---------------------
  await fx(`setJob('verified')`);
  await waitFor(async () => (await trigger()) === 'Processing', 'job state pushed while closed');
  await js(`document.querySelector('[data-setup-trigger]').click()`); await waitText('Prepared and verified');
  review = await panel();
  assert(review.includes('not running yet') && review.includes('Packages are not models'));
  assert(review.includes('Processing readiness reported by the engine: not ready.'));
  assert((await panel()).includes('Not downloaded') && review.includes('About 2.51 GB (catalogue estimate)') && review.includes('Open Models and licences'));
  assert(!review.includes('Ready to use'), 'verified packages are never shown as processing ready');
  assert.equal(await calls('activate'), 0, 'nothing switches automatically');
  await capture('05-verified-models-next');
  await fx(`fx.activation = 'refuse:busy'`); await press('Switch to these packages'); await waitText('Your current Library is unchanged');
  assert((await panel()).includes('MediaWell is switching its library or runtime'));
  await fx(`fx.activation = 'refuse:engineStop'`); await press('Switch to these packages'); await waitText('Quit MediaWell');
  assert.equal(await js(`document.querySelectorAll('.recording-row').length`), 2, 'Library intact after refusals');
  assert((await panel()).includes('Prepared and verified'), 'job remains verified after refusals');
  await fx(`fx.activation = 'activated'`);
  await press('Switch to these packages'); await waitText('The prepared packages are now running');
  assert.equal(await calls('activate'), 3);
  const sync = await js('(() => { const f = window.setupFixture.fx; return { at: f.activatedAt, reads: f.readTimes.filter(t => t >= f.activatedAt).length }; })()');
  assert(sync.reads >= 1, 'library is reloaded after the engine switches');
  await capture('06-activated');
  for (const [outcome, title] of [['recovered', 'did not start; your previous runtime is running'], ['failed', 'Neither runtime started'], ['activated-unrecorded', 'running, but not recorded']]) {
    await fx(`setJob('verified')`); await fx(`fx.activation = ${JSON.stringify(outcome)}`);
    await waitText('Switch to these packages'); await press('Switch to these packages'); await waitText(title);
  }
  passed.push('activation is explicit; busy and engine-stop refusals keep the Library and the verified job; activated, activated-unrecorded, recovered and failed outcomes each get their own plain text; the Library reloads after a switch');

  // ---- 6. retained, interrupted, typed discard -------------------------------------------
  await fx(`setJob('retained', { reason: 'MediaWell kept files it did not create or that changed.', retained: ['wheels/unknown.bin'] })`);
  await waitText('Kept for you to inspect');
  review = await panel();
  assert(review.includes('1 item kept') && review.includes('wheels/unknown.bin') && review.includes('MediaWell kept files it did not create'));
  assert.deepEqual((await buttons()).filter(b => !/^(Later|Open |Check|Change|Remove this preparation)/.test(b)), [], 'only the typed removal is offered');
  await press('Remove this preparation'); await press('Remove');
  await waitText('Nothing was removed. MediaWell kept 1 item');
  assert.equal(await calls('discard'), 1);
  await fx(`setJob('interrupted', { reason: 'A package download was interrupted. Resume to continue.' })`);
  await waitText('Interrupted'); await press('Resume'); await waitText('Downloading packages');
  assert.equal(await calls('resume'), 2);
  await press('Cancel preparation'); await press('Cancel and delete'); await waitFor(async () => !(await has('Downloading packages')), 'job cancelled');
  passed.push('retained files are explained with only a typed removal; interrupted jobs resume; cancel asks for confirmation');

  // ---- 7. blocked, remote-only, covered, begin refusal ------------------------------------
  await fx(`fx.kind = 'blocked'`); await press('Check what is needed'); await waitText('Cannot prepare this on this Mac yet');
  review = await panel();
  assert(review.includes('Not enough free space') && review.includes('This Mac cannot prepare these packages') && review.includes('never sends your media anywhere by itself'));
  assert(!(await buttons()).some(b => b.startsWith('Prepare packages')), 'a blocked plan has no Prepare');
  await capture('07-blocked');
  const before = (await fx('fx.native.length'));
  await press('Open inference Settings'); assert.equal((await fx('fx.native')).slice(before).join(), 'settings:inference');
  await fx(`fx.kind = 'remote'`); await press('Check again'); await waitText('no local packages are added');
  review = await panel();
  assert(review.includes('Settings sends this to Your matching worker') && review.includes('Settings sends this to Your Ollama server') && !review.includes('Prepare packages') && !review.includes('Packages to download now'));
  await capture('08-remote-only');
  await js(`void Object.assign(window.setupFixture.fx, { kind: 'covered', changeOnRecheck: false })`); await press('Check again'); await waitText('already includes these packages');
  await js(`void Object.assign(window.setupFixture.fx, { kind: 'unknown', stable: false })`);
  await press('Change choices');
  assert.equal(await js(`!!document.querySelector('.mw-setup-review')`), false);
  await press('Check what is needed'); await waitFor(() => js(`!!document.querySelector('.mw-setup-ack')`)); await allAcknowledge();
  await fx(`fx.begin = 'planChanged'`); await press('Prepare packages');
  await waitText('Something changed since you reviewed this plan');
  assert.equal(await js(`document.querySelectorAll('.mw-setup-ack input:checked').length`), 0, 'a changed plan from begin needs fresh acknowledgement');
  assert.equal(await disabled('Prepare packages'), true);
  await fx(`fx.begin = ''`);
  await js(`document.querySelectorAll('.mw-setup-choose input')[2].click()`); await delay(80);
  assert.equal(await js(`!!document.querySelector('.mw-setup-review')`), false, 'changing the choice discards the old plan');
  await js(`document.querySelectorAll('.mw-setup-choose input').forEach(i => { if (i.checked) i.click(); })`); await delay(80);
  assert.equal(await disabled('Check what is needed'), true, 'no task selected');
  passed.push('blocked plans explain the block and offer Settings with no Prepare; remote-only and covered plans say nothing is prepared; a changed plan from begin needs fresh acknowledgement; choice changes discard the old plan');

  // ---- 8. commands, palette, rebind, cheat sheet, Escape ----------------------------------
  await closeLater();
  await fx(`command('palette')`); await waitFor(() => js(`!!document.querySelector('[aria-label="Rebind Processing setup"]')`), 'palette row with Rebind');
  assert.equal(await js(`document.querySelector('[aria-label="Rebind Processing setup"]').textContent`), 'Unassigned');
  await js(`[...document.querySelectorAll('.command-row button')].find(b => b.textContent === 'Processing setup').click()`);
  await waitFor(() => js(`!!document.querySelector('aside.mw-setup')`), 'palette runs the command');
  await js(`document.querySelector('aside.mw-setup').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await waitFor(() => js(`!document.querySelector('aside.mw-setup')`), 'Escape closes');
  await fx(`command('cheat')`); await waitFor(() => js(`document.querySelector('.modal')?.textContent.includes('Processing setup')`), 'cheat sheet lists the command');
  await js(`document.querySelector('.modal [aria-label="Close dialog"]').click()`); await delay(100);
  passed.push('the command appears in palette, Rebind and the shortcut sheet from the one registry; Escape closes the panel');

  // ---- 9. narrow layout and unmount ------------------------------------------------------
  window.setSize(1000, 700); await delay(200);
  await openByCommand(); await js(`document.querySelectorAll('.mw-setup-choose input').forEach((i, n) => { if (n < 2) i.click(); })`); await delay(80); await press('Check what is needed'); await waitFor(() => js(`!!document.querySelector('.mw-setup-review')`));
  const narrow = await js(`(() => { const p = document.querySelector('aside.mw-setup').getBoundingClientRect(), m = document.querySelector('.mw-primary').getBoundingClientRect(); return { panel: p.width, primary: m.width, overflow: document.documentElement.scrollWidth > window.innerWidth }; })()`);
  assert(narrow.primary > 250 && narrow.panel >= 290 && !narrow.overflow, 'narrow window keeps the Library and the panel: ' + JSON.stringify(narrow));
  await capture('09-review-narrow');
  window.setSize(1440, 960);
  await fx('unmount()'); await delay(100);
  assert.equal(await fx('fx.listeners.size'), 0, 'unsubscribes on unmount');
  passed.push('1000-pixel window keeps both Library and panel without horizontal overflow; unmount removes the listener');

  // ---- 10. unavailable and stale-state scenarios ------------------------------------------
  for (const flag of ['nobridge', 'rejects']) {
    await load('?s=' + flag); await openByCommand();
    await waitText('not available in this copy of MediaWell');
    review = await panel();
    assert(!review.includes('Check what is needed') && !review.includes('Prepare packages') && !(await js(`!!document.querySelector('.mw-setup-review')`)), 'no fake plan');
    assert.equal(await js(`document.querySelectorAll('.recording-row').length`), 2);
    if (flag === 'nobridge') await capture('10-unavailable');
  }
  await load('?s=slow');
  await waitFor(async () => !!(await fx('fx.holdState !== null')), 'initial state request held');
  await fx(`setJob('downloading')`);
  await fx('release()'); await delay(250);
  assert.equal(await trigger(), 'Processing · preparing', 'an older state response never overwrites a newer pushed state');
  passed.push('missing or failing bridge is truthfully unavailable with no fake plan; an older state response cannot overwrite a newer event');


  // Review regressions use production components with adverse bridge replies and snapshots.
  const repairFailures = [];
  async function regression(name, check) {
    try { await load(''); await openByCommand(); await check(); passed.push(name); }
    catch (error) { repairFailures.push(name + ': ' + error.message); }
  }
  await regression('newer pushed outcomes replace an earlier local activation, including after reopen', async () => {
    await fx(`setJob('verified')`); await press('Switch to these packages'); await waitText('The prepared packages are now running');
    await fx(`fx.state.lastOutcome = {outcome:'failed',running:null,detail:'Neither runtime started',at:'2026-10-28T11:00:00Z',job:'f'.repeat(32)}`);
    await fx(`setJob('failed', {code:'start-failed', reason:'Neither runtime started.'})`); await delay(100);
    assert(await js(`document.querySelector('[aria-label="Last switch"]').textContent.includes('Neither runtime started')`), 'new backend failure must replace old local success');
    await closeLater(); await openByCommand();
    assert(!(await panel()).includes('The prepared packages are now running'));
  });
  await regression('newer authority arriving during activation is not replaced by the older operation reply', async () => {
    await fx(`setJob('verified')`);
    await js(`(() => { const b=window.archiveDesktop.runtimeSetup, original=b.activate; b.activate=async id=>{ const old=await original(id); window.setupFixture.fx.state.lastOutcome={outcome:'failed',running:null,detail:'Later failure',at:'2026-10-28T11:00:00Z',job:id}; window.setupFixture.setJob('failed'); return old; }; })()`);
    await press('Switch to these packages');
    assert(await js(`document.querySelector('[aria-label="Last switch"]').textContent.includes('Neither runtime started')`), 'a stale reply must not undo a newer authoritative outcome');
  });
  await regression('an unrelated snapshot cannot discard a newer completed reply when the follow-up read fails', async () => {
    await fx(`setJob('verified')`);
    await js(`(() => { const b=window.archiveDesktop.runtimeSetup, original=b.activate; b.activate=async id=>{ const result=await original(id); window.setupFixture.fx.state.lastOutcome={outcome:'recovered',running:{kind:'bundled-base',id:'base'},detail:'Earlier result',at:'2026-10-28T09:00:00Z',job:id}; window.setupFixture.emit(); b.state=async()=>{throw new Error('Synthetic read unavailable')}; return result; }; })()`);
    await press('Switch to these packages');
    assert((await panel()).includes('The prepared packages are now running'), 'the completed reply is newer than the unrelated snapshot outcome');
    await fx('emit()'); await delay(80);
    assert((await panel()).includes('The prepared packages are now running'), 'a later-delivered older snapshot cannot replace the newer completed outcome');
  });
  await regression('ambiguous begin failure reconciles state and reports uncertainty without a no-change promise', async () => {
    await press('Check what is needed'); await allAcknowledge(); const before=await calls('state');
    await js(`void (window.archiveDesktop.runtimeSetup.begin=async()=>{ window.setupFixture.setJob('downloading'); throw new Error('Synthetic response loss'); })`);
    await press('Prepare packages'); await waitFor(async () => !(await has('Starting preparation…')));
    const text=await panel();
    assert(!text.includes('Nothing was changed'), 'a rejected response cannot promise no change');
    assert(text.includes('could not confirm') && text.includes('Downloading packages'), 'unknown outcome and current state must both be shown');
    assert((await calls('state'))>before, 'reconcile state after response loss');
  });
  await regression('model setup inventory never claims physical absence or engine readiness', async () => {
    await js(`(() => { const b=window.archiveDesktop.runtimeSetup, original=b.inspect; b.inspect=async roles=>{ const p=await original(roles); p.models.embedding.state='checking'; p.models.transcription.state='incompatible'; return p; }; })()`);
    await press('Check what is needed');
    const text=await panel(); assert(!text.includes('Not on this Mac yet'), 'unverified inventory is not physical absence');
    assert(text.includes('Verification not complete') && text.includes('do not match'), 'checking and incompatible states stay distinct');
    assert(text.includes('Models and readiness') && text.includes('Ready on this Mac'), 'existing engine model readiness remains separate');
  });
  await regression('failed activation offers Resume then verification before a new Switch', async () => {
    await fx(`setJob('verified')`); await fx(`fx.activation='failed'`); await press('Switch to these packages'); await waitText('Neither runtime started');
    const text=await panel(); assert(!text.includes('use Switch to these packages to try again'), 'no unavailable Switch instruction');
    assert(text.includes('Choose Resume') && text.includes('verified'), 'explain available re-verification path');
    assert((await buttons()).some(b=>b==='Resume'));
    await press('Resume'); await fx(`setJob('verified')`); await waitText('Switch to these packages');
  });
  await regression('complete removal keeps its confirmation after the job card disappears and panel reopens', async () => {
    await fx(`setJob('interrupted')`); await press('Remove this preparation'); await press('Remove');
    await waitFor(async()=>!(await js(`!!document.querySelector('.mw-setup-job')`)));
    assert((await panel()).includes('Removed. Nothing was kept.'), 'complete removal confirmation survives card removal');
    await closeLater(); await openByCommand(); assert((await panel()).includes('Removed. Nothing was kept.'));
  });
  assert.deepEqual(repairFailures, [], 'runtime setup review regressions');

  const serious = errors.filter(message => !message.includes('404') && !message.includes('ERR_') && !message.includes('Content-Security-Policy') && !message.includes('Unimplemented'));
  assert.deepEqual(serious, []);
  process.stdout.write('MEDIAWELL_SETUP_TEST ' + JSON.stringify({ passed, screenshots: shots, hidden: !window.isVisible() }, null, 2) + '\n');
}).catch(error => { process.stderr.write('Passed before failure: ' + JSON.stringify(passed.length) + '\n' + error.stack + '\n'); process.exitCode = 1; }).finally(async () => {
  window?.destroy(); if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } app.exit(process.exitCode || 0);
});
