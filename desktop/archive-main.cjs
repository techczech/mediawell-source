'use strict';

const electron = require('electron');
const { app, BrowserWindow, dialog, ipcMain, session, Menu, shell } = electron;
const { randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { ArchiveRuntime } = require('./archive-runtime.cjs');
const { restoreArchiveRenderer } = require('./archive-renderer.cjs');
const { mediaTarget, ArchiveMediaWindows } = require('./archive-media.cjs');
const { bootstrapURL, exactOrigin, validateSender, chooseKind, allowNavigation, requestHeaders, modelLicenceURL } = require('./archive-security.cjs');

const smoke = process.argv.includes('--smoke-test');
const bootstrapFile = path.join(__dirname, 'archive-bootstrap.html');
const bootstrap = bootstrapURL(bootstrapFile);
let window;
let runtime;
let mediaWindows;
let sharedShell;
let closing = false;
let canQuit = false;

app.setName('Archive Search');
app.enableSandbox();
if (smoke) {
  // A hidden test must never touch the user's real application state.
  if (!process.env.ARCHIVE_SEARCH_SMOKE_ROOT || !path.isAbsolute(process.env.ARCHIVE_SEARCH_SMOKE_ROOT)) {
    process.stderr.write('ARCHIVE_SMOKE_RESULT {"ok":false,"error":"An absolute isolated smoke root is required."}\n');
    app.exit(2);
  } else {
    app.setPath('userData', path.join(process.env.ARCHIVE_SEARCH_SMOKE_ROOT, 'browser'));
    app.setPath('sessionData', path.join(process.env.ARCHIVE_SEARCH_SMOKE_ROOT, 'browser'));
  }
}

const primary = app.requestSingleInstanceLock(smoke ? { smoke: true } : {});
if (!primary) app.quit();
else {
  app.on('second-instance', () => { if (!smoke && window) { window.restore(); window.show(); window.focus(); } });
  app.on('before-quit', event => {
    if (canQuit) return;
    event.preventDefault();
    if (closing) return;
    closing = true;
    void (async () => {
      mediaWindows?.close();
      await runtime?.close();
      await sharedShell?.close();
      canQuit = true;
      app.quit();
    })();
  });
  app.on('window-all-closed', () => app.quit());
  process.once('SIGTERM', () => app.quit());
  process.once('SIGINT', () => app.quit());
  app.whenReady().then(launch).catch(async () => {
    if (smoke) finishSmoke({ ok: false, error: 'Archive Search could not start.' });
    else {
      await dialog.showMessageBox({ type: 'error', title: 'Archive Search', message: 'Archive Search could not start.', detail: 'Re-download the application and try again.' });
      app.quit();
    }
  });
}

function handle(channel, callback) {
  ipcMain.handle(channel, async (event, ...args) => {
    validateSender(event, window?.webContents, bootstrap, runtime.origin);
    return callback(...args);
  });
}

function noArguments(args) { if (args.length) throw new TypeError('This action takes no arguments.'); }

async function launch() {
  if (smoke) app.dock?.hide();
  Menu.setApplicationMenu(null);
  const support = smoke ? path.join(process.env.ARCHIVE_SEARCH_SMOKE_ROOT, 'support') : path.join(app.getPath('appData'), 'Archive Search');
  const resources = app.isPackaged ? process.resourcesPath : (process.env.ARCHIVE_SEARCH_RESOURCES || path.join(__dirname, 'resources'));
  runtime = new ArchiveRuntime({ resources, support, version: app.getVersion() });
  const trustedContents = new Set();
  const browserSession = session.fromPartition(`archive-search-${process.pid}`);
  browserSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  browserSession.setPermissionCheckHandler(() => false);
  browserSession.on('will-download', event => event.preventDefault());
  browserSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    const shellFiles = ['archive-bootstrap.html', 'archive-bootstrap.js', 'archive-bootstrap.css'].map(file => bootstrapURL(path.join(__dirname, file)));
    // Engine requests pass the runtime's gate: held during a project switch check,
    // counted while running, refused when they belong to an earlier project.
    if (exactOrigin(details.url, runtime.origin)) { runtime.gate.admit(details, callback); return; }
    callback({ cancel: !shellFiles.includes(details.url) && !details.url.startsWith('devtools://') });
  });
  browserSession.webRequest.onCompleted({ urls: ['<all_urls>'] }, details => runtime.gate.finished(details));
  browserSession.webRequest.onErrorOccurred({ urls: ['<all_urls>'] }, details => runtime.gate.finished(details));
  browserSession.webRequest.onBeforeSendHeaders({ urls: ['<all_urls>'] }, (details, callback) => {
    callback({ requestHeaders: requestHeaders(details, runtime.origin, runtime.token, trustedContents) });
  });
  // The engine's CSP remains effective even if a future API handler forgets it.
  browserSession.webRequest.onHeadersReceived((details, callback) => {
    const headers = { ...details.responseHeaders };
    if (exactOrigin(details.url, runtime.origin)) {
      for (const key of Object.keys(headers)) if (key.toLowerCase() === 'content-security-policy') delete headers[key];
      headers['Content-Security-Policy'] = ["default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"];
    }
    callback({ responseHeaders: headers });
  });
  window = new BrowserWindow({
    title: 'Archive Search', width: 1440, height: 960, minWidth: 900, minHeight: 620,
    show: false, backgroundColor: '#f7f7f5',
    webPreferences: {
      preload: path.join(__dirname, 'archive-preload.cjs'), session: browserSession,
      additionalArguments: [`--mediawell-app-version=${app.getVersion()}`],
      contextIsolation: true, sandbox: true, nodeIntegration: false,
      nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
      webSecurity: true, allowRunningInsecureContent: false, webviewTag: false,
      backgroundThrottling: false, devTools: !app.isPackaged,
    },
  });
  // Closing the library still quits the managed app when Settings is open.
  window.on('close', event => { if (!closing) { event.preventDefault(); app.quit(); } });
  sharedShell = await (await import('./mediawell-shell.mjs')).installMediaWellShell({
    electron, mainWindow: window, runtime, support, hidden: smoke,
    validateMain: event => validateSender(event, window?.webContents, bootstrap, runtime.origin),
    teachingAssets: app.isPackaged ? path.join(process.resourcesPath, 'teaching-example') : path.join(__dirname, 'teaching-example'),
    // Nothing from the previous project stays on screen: its source windows close
    // and the main window shows the engine status page until the next one is ready.
    beforeProjectSwitch: async () => {
      mediaWindows?.close();
      if (!window.isDestroyed() && window.webContents.getURL() !== bootstrap) await window.loadFile(bootstrapFile).catch(() => {});
    },
  });
  // Startup recovery already chose the coherent project (the library if the example
  // could not be verified); the engine starts with that one data root.
  if (sharedShell.teaching) runtime.useProject(sharedShell.teaching.initialProject);
  trustedContents.add(window.webContents.id);
  mediaWindows = new ArchiveMediaWindows({ BrowserWindow, session: browserSession, runtime, parent: window, hidden: smoke, trustedContents });
  let lastGesture = 0;
  window.webContents.on('before-mouse-event', (_event, input) => { if (input.type === 'mouseDown' || input.type === 'mouseUp') lastGesture = Date.now(); });
  window.webContents.on('before-input-event', (_event, input) => {
    if (input.type === 'keyDown' && input.key && !['Control', 'Meta', 'Alt', 'Shift', 'CapsLock', 'Fn'].includes(input.key)) lastGesture = Date.now();
  });
  window.webContents.setWindowOpenHandler(details => {
    const media = mediaTarget(details.url, runtime.origin);
    if (media && exactOrigin(window.webContents.getURL(), runtime.origin)) {
      void mediaWindows.open(media.id, media.start).catch(async () => {
        if (!smoke && !closing) await dialog.showMessageBox(window, { type: 'error', message: 'The original recording could not be opened.', detail: 'Check that its source is still available, then try again.' });
      });
      return { action: 'deny' };
    }
    // Only a recent native click/key action can open one of the pinned model licences.
    if (!smoke && Date.now() - lastGesture < 1500 && modelLicenceURL(details.url) && exactOrigin(window.webContents.getURL(), runtime.origin)) {
      lastGesture = 0;
      void shell.openExternal(details.url, { activate: true }).catch(() => {});
    }
    return { action: 'deny' };
  });
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.webContents.on('will-navigate', (event, url) => { if (!allowNavigation(url, bootstrap, runtime.origin)) event.preventDefault(); });
  window.webContents.on('will-redirect', (event, url) => { if (!allowNavigation(url, bootstrap, runtime.origin)) event.preventDefault(); });
  window.webContents.on('will-frame-navigate', details => { if (!details.isMainFrame || !allowNavigation(details.url, bootstrap, runtime.origin)) details.preventDefault(); });
  let previousCrash = 0;
  let crashCount = 0;
  window.webContents.on('render-process-gone', () => {
    if (closing) return;
    crashCount = Date.now() - previousCrash < 15_000 ? crashCount + 1 : 1;
    previousCrash = Date.now();
    if (crashCount > 2) runtime.update('error', 'renderer', 'The application display could not recover.', 'Choose Retry to restart the archive connection.');
    void restoreArchiveRenderer({ window, runtime, bootstrapFile });
  });
  handle('archive:runtime-status', (...args) => { noArguments(args); return runtime.status(); });
  handle('archive:prepare-runtime', (...args) => { noArguments(args); void runtime.prepare(); });
  handle('archive:retry-runtime', (...args) => { noArguments(args); void runtime.retry(); });
  // Native dialogs hold the active-project lease, so no switch happens under them.
  handle('archive:choose-sources', (...args) => sharedShell.leased(() => chooseSources(...args)));
  handle('archive:save-export', (...args) => { noArguments(args); return sharedShell.leased(saveExport); });
  runtime.on('state', state => {
    if (closing || window.isDestroyed()) return;
    if (state.status === 'ready') void window.loadURL(runtime.origin).catch(() => restoreArchiveRenderer({ window, runtime, bootstrapFile }));
    else if (state.status === 'error') {
      mediaWindows.close();
      if (window.webContents.getURL() !== bootstrap) void window.loadFile(bootstrapFile);
    }
  });
  await window.loadFile(bootstrapFile);
  if (!smoke) window.show();
  await runtime.initialise();
  if (smoke) await runSmoke();
  else if (runtime.state.status === 'installed') await runtime.start();
}

async function chooseSources(kind, ...extra) {
  noArguments(extra);
  chooseKind(kind);
  const properties = kind === 'folder' ? ['openDirectory'] : ['openFile', ...(kind === 'files' ? ['multiSelections'] : [])];
  const filters = kind === 'folder' ? [] : kind === 'archive' ? [{ name: 'ZIP archive', extensions: ['zip'] }] : [{ name: 'Audio, video and images', extensions: ['mp4', 'mov', 'mkv', 'webm', 'm4v', 'avi', 'mp3', 'wav', 'm4a', 'flac', 'ogg', 'aac', 'jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'tif', 'tiff'] }];
  const result = await dialog.showOpenDialog(window, { title: kind === 'folder' ? 'Choose media folder' : kind === 'archive' ? 'Choose media archive' : 'Choose media', properties, filters });
  if (result.canceled) return [];
  if (result.filePaths.length > 10_000) throw new Error('Choose fewer recordings at once.');
  for (const filename of result.filePaths) {
    if (!path.isAbsolute(filename) || filename.includes('\0')) throw new Error('The selected path is invalid.');
    const stat = await fs.stat(filename);
    if (kind === 'folder' ? !stat.isDirectory() : !stat.isFile()) throw new Error('Select a supported recording or folder.');
    if (kind !== 'folder' && !filters[0].extensions.includes(path.extname(filename).slice(1).toLowerCase())) throw new Error('Select a supported video or ZIP archive.');
  }
  return result.filePaths;
}

async function saveExport() {
  if (runtime.state.status !== 'ready') throw new Error('Start the archive engine before exporting.');
  const selection = await dialog.showSaveDialog(window, { title: 'Export archive catalogue and transcripts', defaultPath: 'archive-search-export.json', filters: [{ name: 'JSON export', extensions: ['json'] }] });
  if (selection.canceled || !selection.filePath) return { saved: false };
  if (path.extname(selection.filePath).toLowerCase() !== '.json') throw new Error('Choose a JSON destination so that a recording cannot be overwritten.');
  let temporary;
  try {
    try {
      const existing = await fs.lstat(selection.filePath);
      if (!existing.isFile() || existing.isSymbolicLink()) throw new Error('Unsafe destination');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const response = await runtime.request('/api/desktop/export');
    if (!response.ok) throw new Error('Export unavailable');
    // A bounded response avoids an unexpectedly large renderer-independent allocation.
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 128 * 1024 * 1024) throw new Error('Export too large');
        chunks.push(value);
      }
    } finally { await reader.cancel(); }
    const data = Buffer.concat(chunks);
    JSON.parse(data.toString('utf8'));
    temporary = path.join(path.dirname(selection.filePath), `.archive-search-export-${randomBytes(12).toString('hex')}.tmp`);
    await fs.writeFile(temporary, data, { mode: 0o600, flag: 'wx' });
    await fs.rename(temporary, selection.filePath);
    temporary = null;
    return { saved: true };
  } catch {
    throw new Error('The export could not be saved. Check the destination and try again.');
  } finally {
    if (temporary) await fs.rm(temporary, { force: true });
  }
}

async function runSmoke() {
  const { smokeArchiveWindow } = require('./archive-smoke.cjs');
  try {
    const result = await smokeArchiveWindow({ window, runtime, mediaWindows, sharedShell, mode: process.env.ARCHIVE_SEARCH_SMOKE_MODE || 'bootstrap', packaged: app.isPackaged });
    finishSmoke({ ok: true, ...result });
  } catch (error) {
    finishSmoke({ ok: false, error: error.message });
  }
}

function finishSmoke(result) {
  process.stdout.write(`ARCHIVE_SMOKE_RESULT ${JSON.stringify(result)}\n`);
  process.exitCode = result.ok ? 0 : 1;
  app.quit();
}
