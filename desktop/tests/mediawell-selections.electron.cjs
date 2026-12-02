'use strict';
// Hidden desktop journey with the real renderer, preload, vault/task authorities, content socket
// and bundled engine. All support and sources are generated under an explicit scratch folder.
const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const electron = require('electron');
const { app, BrowserWindow, ipcMain, session } = electron;
const { ArchiveRuntime } = require('../archive-runtime.cjs');
const { ENGINE_CSP, browseControlRoute, requestHeaders } = require('../archive-security.cjs');
const { NETWORK_PROFILE } = require('../archive-smoke.cjs');
const { figuresPdf } = require('./fixtures/pdf-fixtures.cjs');

const root = path.resolve(__dirname, '../..');
const scratch = process.env.MW_SELECTION_TEST_ROOT;
const resources = process.env.MW_SELECTION_TEST_RESOURCES;
if (!scratch || !path.isAbsolute(scratch) || !resources || !path.isAbsolute(resources)) throw new Error('Specify isolated absolute scratch and resources paths.');
app.setPath('userData', path.join(scratch, 'profile'));
app.setPath('sessionData', path.join(scratch, 'profile'));
app.enableSandbox();
app.on('window-all-closed', () => {});

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cfc0f01f0005000201e2219bc70000000049454e44ae426082', 'hex');
function wav() {
  const rate = 8000, bytes = rate * 14, head = Buffer.alloc(44);
  head.write('RIFF'); head.writeUInt32LE(36 + bytes, 4); head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate, 28); head.writeUInt16LE(1, 32);
  head.writeUInt16LE(8, 34); head.write('data', 36); head.writeUInt32LE(bytes, 40);
  return Buffer.concat([head, Buffer.alloc(bytes, 128)]);
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
let runtime, shell, window;

async function run() {
  app.dock?.hide();
  const engine = path.join(await fs.realpath(resources), 'engine');
  const index = path.join(engine, 'web/dist/index.html');
  const freshRenderer = await fs.readFile(index).catch(error => {
    throw new Error(`Fresh Selection renderer build is missing or unreadable: ${index}`, { cause: error });
  });
  for (const file of [index, path.join(engine, 'rag_worker/storage.py')]) {
    assert.equal(await fs.realpath(file), file, 'Stage the fresh renderer and its engine together without symlinks.');
  }
  const support = path.join(scratch, 'support');
  const folder = path.join(scratch, 'media');
  const record = path.join(scratch, 'record');
  const otherFolder = path.join(scratch, 'other-media');
  const otherRecord = path.join(scratch, 'other-record');
  const files = { 'Harbour.png': PNG, 'Interview.wav': wav(), 'Report.pdf': figuresPdf() };
  if (process.env.MW_SELECTION_TEST_JOB === 'compare') files['Radio.wav'] = wav();
  for (const dir of [support, folder, record, otherFolder, otherRecord]) await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  for (const [name, bytes] of Object.entries(files)) await fs.writeFile(path.join(folder, name), bytes);
  await fs.writeFile(path.join(otherFolder, 'Harbour.png'), PNG);

  runtime = new ArchiveRuntime({ resources, support, version: 'selection-test',
    spawnProcess: (executable, args, options) => spawn('/usr/bin/sandbox-exec', ['-p', NETWORK_PROFILE, executable, ...args], options),
  });
  const isolated = session.fromPartition('selection-test');
  let holdInspect = false;
  let releaseInspect;
  let holdRead = false;
  let releaseRead;
  isolated.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    if (holdInspect && /\/api\/browse\/items\/[^/]+\/[^/?]+\?revision=/.test(details.url)) {
      holdInspect = false;
      releaseInspect = () => callback({ cancel: false });
      return;
    }
    if (holdRead && /\/api\/browse\/items\/[^/]+\/[^/]+\/read\?/.test(details.url)) {
      holdRead = false;
      releaseRead = () => callback({ cancel: false });
      return;
    }
    callback({ cancel: !runtime.origin || !details.url.startsWith(runtime.origin + '/') || browseControlRoute(details.url) });
  });
  isolated.webRequest.onBeforeSendHeaders({ urls: ['<all_urls>'] }, (details, callback) =>
    callback({ requestHeaders: requestHeaders(details, runtime.origin, runtime.token, new Set(window && !window.isDestroyed() ? [window.webContents.id] : [])) }));
  isolated.webRequest.onHeadersReceived((details, callback) =>
    callback({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [ENGINE_CSP] } }));
  ipcMain.handle('archive:runtime-status', () => runtime.status());
  let chosen;
  const safeStorage = { isEncryptionAvailable: () => false };
  const { installMediaWellShell } = await import('../mediawell-shell.mjs');
  const openWindow = async () => {
    const mainWindow = new BrowserWindow({ width: 1440, height: 960, show: false, webPreferences: {
      preload: path.join(root, 'desktop/archive-preload.cjs'), session: isolated, sandbox: true,
      contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    } });
    window = mainWindow;
    mainWindow.webContents.setAudioMuted(true);
    mainWindow.webContents.on('console-message', details => { if (details.level === 'error') process.stderr.write(details.message + '\n'); });
    shell = await installMediaWellShell({
      electron: { ...electron, safeStorage, dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [chosen] }) } },
      mainWindow, runtime, support, hidden: true,
      validateMain: event => {
        if (event.sender !== mainWindow.webContents || !event.senderFrame?.url.startsWith(runtime.origin + '/')) throw new Error('Untrusted fixture sender.');
      },
    });
  };
  const restartWindowAndEngine = async () => {
    const previousWindow = window;
    const previousWindowId = previousWindow.id;
    const previousEnginePid = runtime.engine.pid;
    await shell.close();
    shell = undefined;
    previousWindow.destroy();
    assert.equal(previousWindow.isDestroyed(), true);
    await openWindow();
    assert.notEqual(window.id, previousWindowId);
    await runtime.switchProject(runtime.project);
    assert.equal(runtime.state.status, 'ready');
    assert.notEqual(runtime.engine.pid, previousEnginePid);
  };
  await openWindow();
  await runtime.initialise();
  await runtime.start();
  assert.equal(runtime.state.status, 'ready', JSON.stringify(runtime.state));
  const served = await fetch(runtime.origin + '/', {
    headers: { Authorization: `Bearer ${runtime.token}`, Origin: runtime.origin },
    redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  assert.equal(served.status, 200, 'The journey engine must serve the fresh renderer.');
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), freshRenderer, 'The served renderer differs from the fresh build.');
  const make = async (name, source, records) => {
    chosen = source;
    const { picks } = await shell.vaults.chooseFolders();
    chosen = records;
    const target = await shell.vaults.chooseRecordFolder();
    return shell.vaults.create(name, picks.map(pick => pick.pick), target.pick);
  };
  const vault = await make('Harbour research', folder, record);
  const second = await make('Another vault', otherFolder, otherRecord);

  const js = source => window.webContents.executeJavaScript(source, true);
  const wait = async (source, label) => {
    for (let until = Date.now() + 15_000; Date.now() < until;) {
      const value = await js(source);
      if (value) return value;
      await pause(55);
    }
    throw new Error('Timed out: ' + label + '\n' + await js('document.body.innerText.slice(0, 1600)'));
  };
  const click = async (selector, words) => {
    const match = `[...document.querySelectorAll(${JSON.stringify(selector)})].find(e => !e.disabled && e.textContent.includes(${JSON.stringify(words)}))`;
    await wait(`!!(${match})`, words);
    await js(`(${match}).click()`);
  };
  const input = (selector, value) => js(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(element,${JSON.stringify(value)});
    element.dispatchEvent(new Event('input',{bubbles:true}));
  })()`);
  const shot = async name => {
    assert.equal(window.isVisible(), false);
    await fs.writeFile(path.join(scratch, name + '.png'), (await window.webContents.capturePage()).toPNG());
  };
  const add = async (selector, label, name, capture) => {
    await click(selector, label);
    await wait(`!!document.querySelector('[data-part="add-to-selection"] .pl-new')`, 'selection chooser ready');
    if (capture) await shot(capture);
    if (name) {
      await input('[aria-label="New selection name"]', name);
      await click('[data-part="add-to-selection"] button', 'Create and add');
    } else await click('[data-part="add-to-selection"] .pl-choice', 'Harbour study');
    await wait(`document.querySelector('[data-part="name"] b')?.textContent === 'Harbour study'`, 'saved reference opens the Selection');
    await click('button', 'Back to Harbour research');
    await wait(`document.querySelectorAll('.mw-tile').length === ${Object.keys(files).length}`, 'back at the folder');
  };
  const cli = id => promisify(execFile)(process.env.MW_SELECTION_TEST_NODE || 'node',
    [path.join(root, 'desktop/mediawell-library-cli.mjs'), 'selections', id, '--support', support]);
  const start = async (count = Object.keys(files).length) => {
    await window.loadURL(runtime.origin);
    await click('button', 'Harbour research');
    await wait(`document.querySelectorAll('.mw-tile').length === ${count}`, 'invented sources');
  };
  await start();
  if (process.env.MW_SELECTION_TEST_JOB === 'compare') {
    const { compare } = require('./fixtures/selections-compare.cjs');
    await compare({ js, click, wait, shot, start, vault, folder, files, input, pause, hold: () => {
      holdRead = true;
      return () => releaseRead;
    } });
    return;
  }
  if (process.env.MW_SELECTION_TEST_JOB === 'play') {
    const { play } = require('./fixtures/selections-play.cjs');
    await play({ js, click, wait, shot, cli, start, restartWindowAndEngine, runtime, vault, folder, files, input });
    return;
  }
  await assert.rejects(cli(second.vaultId), /vault|access|open/i);
  await click('.mw-tile', 'Harbour.png');
  await add('.ph-acts button', 'Add to a selection', 'Harbour study', 'add-photo');
  await click('.mw-tile', 'Report.pdf');
  await wait(`document.querySelector('.do-cap')?.textContent.includes('page 1 of 3')`, 'PDF page one');
  await add('.do-acts button', 'Add to a selection', null, 'add-page');
  await click('.mw-tile', 'Report.pdf');
  await wait(`document.querySelector('.do-cap')?.textContent.includes('page 1 of 3')`, 'PDF page one again');
  await click('.do-acts button', 'Show figures');
  await wait(`document.querySelectorAll('.do-figure').length >= 2`, 'checked PDF figures');
  await add('.do-figures li:nth-child(2) button', 'Add to a selection', null, 'add-figure');
  await click('.mw-tile', 'Interview.wav');
  await add('.rc-acts button', 'Add this moment to a selection', null, 'add-moment');
  const findReport = async () => {
    await click('.vf-places button', 'Explore');
    await click('button', 'File names');
    await input('input[aria-label=Find]', 'Report');
    await click('.mx-ex-find button', 'Search');
  };
  await findReport();
  await add('.mx-hit button', 'Add to a selection', null, 'add-find');
  await findReport();

  // Hold the live source check until the renderer switched. It cannot subsequently save.
  await click('.mx-hit button', 'Add to a selection');
  await input('[aria-label="New selection name"]', 'Too late');
  holdInspect = true;
  await click('[data-part="add-to-selection"] button', 'Create and add');
  for (let tries = 0; tries < 100 && !releaseInspect; tries++) await pause(20);
  assert.equal(typeof releaseInspect, 'function');
  await click('.vf-namebtn', 'Harbour research');
  await click('.vf-switch button', 'Another vault');
  await wait(`document.querySelector('.vf-namebtn')?.textContent.includes('Another vault')`, 'vault switch');
  releaseInspect();
  await pause(100);
  const { entries: [entry, late] } = JSON.parse((await cli(vault.vaultId)).stdout);
  assert.equal(late, undefined);
  assert.deepEqual(JSON.parse((await cli(second.vaultId)).stdout).entries, []);
  assert.deepEqual(entry.items.map(item => item.path.split('/').pop()), ['Harbour.png', 'Report.pdf', 'Report.pdf', 'Interview.wav', 'Report.pdf']);
  assert.deepEqual(entry.items.map(item => item.place), [undefined, { page: 1 }, { page: 1, figure: 2 }, { start: 0, end: 0 }, undefined]);
  for (const [name, bytes] of Object.entries(files)) assert.deepEqual(await fs.readFile(path.join(folder, name)), bytes);
  console.log('SELECTIONS_ADD_OK', JSON.stringify({ anchors: entry.items.length, screenshots: 5, cli: 'same saved order' }));
}

async function end(code) {
  try { await runtime?.close(); await shell?.close(); } catch (error) { console.error(error); code = 1; }
  window?.destroy();
  app.exit(code);
}
app.whenReady().then(run).then(() => end(0), error => { console.error(error); return end(1); });
