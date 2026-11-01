'use strict';

const electron = require('electron');
const { app, BrowserWindow, dialog, ipcMain, session, Menu, shell } = electron;
const { randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { ArchiveRuntime, runtimeActions } = require('./archive-runtime.cjs');
const { restoreArchiveRenderer } = require('./archive-renderer.cjs');
const { mediaTarget, ArchiveMediaWindows } = require('./archive-media.cjs');
const { ENGINE_CSP, bootstrapURL, exactOrigin, validateSender, chooseKind, allowNavigation, requestHeaders, modelLicenceURL, browseControlRoute } = require('./archive-security.cjs');
const { prepareSupport, SUPPORT_REFUSED, joinLibrary, leaveLibrary, LIBRARY_REFUSED } = require('./mediawell-support.cjs');

const smoke = process.argv.includes('--smoke-test');
const smokeMode = process.env.ARCHIVE_SEARCH_SMOKE_MODE || 'bootstrap';
const bootstrapFile = path.join(__dirname, 'archive-bootstrap.html');
const bootstrap = bootstrapURL(bootstrapFile);
let window;
let runtime;
let mediaWindows;
let sharedShell;
let closing = false;
let canQuit = false;
const SMOKE_CIPHER = { isEncryptionAvailable: () => false, encryptString() { throw new Error('Unavailable in hidden tests.'); }, decryptString() { throw new Error('Unavailable in hidden tests.'); } };

// Application support: MediaWell's own folder with its Chromium profile inside, and the
// Archive Search folder it copies once (mediawell-migration.mjs). A hidden test uses an
// existing, absolute, private isolated root for all three, checked before any of them
// is touched; without one it exits before the profile, lock or support folder exist.
// A hidden test has the product's own layout (profile inside support) under its root.
const smokeRoot = smoke ? isolatedRoot(process.env.ARCHIVE_SEARCH_SMOKE_ROOT) : null;
const locations = !smoke ? productLocations(app.getPath('appData'))
  : smokeRoot && { support: path.join(smokeRoot, 'support'), browser: path.join(smokeRoot, 'support/browser'), legacy: path.join(smokeRoot, 'legacy-support') };

app.setName('MultiWell');
app.enableSandbox();
if (smoke && !smokeRoot) {
  process.stderr.write('ARCHIVE_SMOKE_RESULT {"ok":false,"error":"An absolute isolated smoke root is required."}\n');
  process.stdout.write('ARCHIVE_SMOKE_RESULT {"ok":false,"refused":"smoke-root"}\n');
  app.exit(2);
} else if (!prepareSupport(locations.support).ok) {
  refuseSupport();
} else {
  app.setPath('userData', locations.browser);
  app.setPath('sessionData', locations.browser);
  start();
}

// The support folder is unusable: nothing is created in it or in the Archive Search
// folder. Chromium's profile goes to a new private temporary folder (never the default,
// which is the refused folder itself), removed again at exit; no instance lock is taken.
function refuseSupport() {
  const fss = require('node:fs');
  const profile = fss.mkdtempSync(path.join(smoke ? smokeRoot : require('node:os').tmpdir(), 'mediawell-refused-'));
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  // Removed at process exit; Chromium's own last shutdown files (its Local State and GPU
  // cache) can still appear after that, inside this private temporary folder only.
  process.once('exit', () => { try { fss.rmSync(profile, { recursive: true, force: true }); } catch {} });
  app.whenReady().then(async () => {
    if (smoke) {
      process.stdout.write(`ARCHIVE_SMOKE_RESULT ${JSON.stringify({ ok: smokeMode === 'support-refusal', mode: smokeMode, packaged: app.isPackaged, refused: 'support' })}\n`);
      process.exitCode = smokeMode === 'support-refusal' ? 0 : 1;
    } else {
      await dialog.showMessageBox({ type: 'error', title: 'MultiWell', message: SUPPORT_REFUSED.message, detail: SUPPORT_REFUSED.detail }).catch(() => {});
    }
    app.quit();
  });
}

function isolatedRoot(root) {
  if (!root || !path.isAbsolute(root) || root.includes('\0')) return null;
  try {
    const stat = require('node:fs').lstatSync(root);
    return stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid() && !(stat.mode & 0o022) ? path.resolve(root) : null;
  } catch { return null; }
}

function productLocations(appData) {
  const support = path.join(appData, 'MediaWell');
  return { support, browser: path.join(support, 'browser'), legacy: path.join(appData, 'Archive Search') };
}

function start() {
const primary = app.requestSingleInstanceLock(smoke ? { smoke: true } : {});
if (!primary) app.quit();
else {
  app.on('second-instance', () => { if (!smoke && window) { window.restore(); window.show(); window.focus(); } });
  app.on('before-quit', event => {
    if (canQuit) return;
    event.preventDefault();
    if (closing) return;
    closing = true;
    // Hidden runs report each quit step and fail visibly (exit 3) instead of hanging.
    const step = name => { if (smoke) process.stdout.write(`ARCHIVE_SMOKE_STAGE quit-${name}\n`); };
    if (smoke) setTimeout(() => { step('timeout'); app.exit(3); }, 60_000).unref();
    void (async () => {
      // A failed step must not leave the app unable to quit.
      try { mediaWindows?.close(); } catch { step('media-error'); }
      // Engine stopped only on proof its process group is gone; otherwise say so.
      let stopped = true;
      await runtime?.close().catch(error => { stopped = false; step(`engine-error-${error?.code || 'unknown'}`); });
      step(stopped ? 'engine-stopped' : 'engine-stop-unconfirmed');
      await sharedShell?.close(step).catch(() => step('shell-error'));
      step('shell-closed');
      if (!stopped && !smoke) {
        await dialog.showMessageBox({ type: 'warning', title: 'MultiWell', message: 'MultiWell could not confirm that its archive engine stopped.',
          detail: 'If MultiWell reports that another engine owns its data when you open it again, restart this Mac first. Your library was not changed.' }).catch(() => {});
      }
      canQuit = true;
      // A hidden run fails visibly (exit 4) rather than reporting a clean stop.
      if (!stopped && smoke) app.exit(4);
      else app.quit();
    })();
  });
  app.on('window-all-closed', () => app.quit());
  process.once('SIGTERM', () => app.quit());
  process.once('SIGINT', () => app.quit());
  app.whenReady().then(launch).catch(async () => {
    if (smoke) finishSmoke({ ok: false, error: 'MultiWell could not start.' });
    else {
      await dialog.showMessageBox({ type: 'error', title: 'MultiWell', message: 'MultiWell could not start.', detail: 'Re-download the application and try again.' });
      app.quit();
    }
  });
}
}

function handle(channel, callback) {
  ipcMain.handle(channel, async (event, ...args) => {
    validateSender(event, window?.webContents, bootstrap, runtime.origin);
    return callback(...args);
  });
}

function noArguments(args) { if (args.length) throw new TypeError('This action takes no arguments.'); }

// Brings an Archive Search library over before anything opens MediaWell's folder. A
// deferral starts nothing: MediaWell offers Try Again or Quit, and a hidden test reports it.
async function supportReady(resources) {
  const { migrateLegacySupport, MigrationDeferred, REASONS } = await import('./mediawell-migration.mjs');
  for (;;) {
    try {
      return await migrateLegacySupport({ legacy: locations.legacy, support: locations.support, version: app.getVersion(),
        python: path.join(resources, 'runtime/python/bin/python3'), engine: path.join(resources, 'engine') });
    } catch (error) {
      const reason = error instanceof MigrationDeferred ? error.reason : 'unexpected';
      if (smoke) return { outcome: 'deferred', reason };
      const choice = await dialog.showMessageBox({ type: 'warning', title: 'MultiWell', buttons: ['Try Again', 'Quit'], defaultId: 0, cancelId: 1,
        message: 'MultiWell has not copied your Archive Search library yet.', detail: `${REASONS[reason]} Your Archive Search files have not been changed.` });
      if (choice.response !== 0) return { outcome: 'deferred', reason };
    }
  }
}

async function launch() {
  if (smoke) app.dock?.hide();
  Menu.setApplicationMenu(null);
  const support = locations.support;
  // Before anything reads the library: a running migration keeps the app out, and from here the
  // app's marker keeps a migration from switching sides under it. The side is fixed for this run.
  const library = joinLibrary(support);
  if (!library.ok) {
    if (smoke) finishSmoke({ ok: smokeMode === 'library-refusal', mode: smokeMode, packaged: app.isPackaged, library: library.reason });
    else {
      await dialog.showMessageBox({ type: 'warning', title: 'MultiWell', ...LIBRARY_REFUSED[library.reason] }).catch(() => {});
      canQuit = true;
      app.quit();
    }
    return;
  }
  process.once('exit', () => leaveLibrary(support));
  const resources = app.isPackaged ? process.resourcesPath : (process.env.ARCHIVE_SEARCH_RESOURCES || path.join(__dirname, 'resources'));
  const migration = await supportReady(resources);
  if (migration.outcome === 'deferred') {
    if (smoke) finishSmoke({ ok: smokeMode === 'migration-refusal', mode: smokeMode, packaged: app.isPackaged, migration });
    else { canQuit = true; app.quit(); }
    return;
  }
  if (smoke && smokeMode === 'migration-refusal') { finishSmoke({ ok: false, error: 'The migration was expected to be deferred.', migration: { outcome: migration.outcome } }); return; }
  if (!smoke && migration.outcome === 'migrated') {
    await dialog.showMessageBox({ type: 'info', title: 'MultiWell', message: 'Your Archive Search library is now in MultiWell.',
      detail: 'MultiWell copied your library, settings, research and Get started progress as they were when the copy finished. MultiWell did not change the Archive Search folder; it stays as a backup, and anything you do in Archive Search from now on is not copied. Prepare the runtime and download models again when MultiWell asks.' +
        (migration.receipt?.credentialEnvelopes ? ' If Settings asks for a saved worker credential, enter it again.' : '') });
  }
  runtime = new ArchiveRuntime({ resources, support, version: app.getVersion() });
  // The hidden harness learns each owned process group as it starts, so a timed-out run
  // can still stop exactly these (smoke-launch.cjs).
  if (smoke) runtime.on('spawned', pid => process.stdout.write(`ARCHIVE_SMOKE_PID ${pid}\n`));
  const trustedContents = new Set();
  const browserSession = session.fromPartition(`archive-search-${process.pid}`);
  browserSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  browserSession.setPermissionCheckHandler(() => false);
  browserSession.on('will-download', event => event.preventDefault());
  browserSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    const shellFiles = ['archive-bootstrap.html', 'archive-bootstrap.js', 'archive-bootstrap.css', 'mediawell-mark.png'].map(file => bootstrapURL(path.join(__dirname, file)));
    // Engine requests pass the runtime's gate: held during a project switch check,
    // counted while running, refused when they belong to an earlier project.
    if (exactOrigin(details.url, runtime.origin)) {
      // Folder grants come only from main (mediawell-browse.mjs), never from a page.
      if (browseControlRoute(details.url)) { callback({ cancel: true }); return; }
      runtime.gate.admit(details, callback);
      return;
    }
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
      headers['Content-Security-Policy'] = [ENGINE_CSP];
    }
    callback({ responseHeaders: headers });
  });
  window = new BrowserWindow({
    title: 'MultiWell', width: 1440, height: 960, minWidth: 900, minHeight: 620,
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
    // Hidden tests never reach the macOS Keychain: saved keys report storage as unavailable.
    electron: smoke ? { ...electron, safeStorage: SMOKE_CIPHER } : electron, mainWindow: window, runtime, support, hidden: smoke,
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
  // Outcomes (including an engine that cannot be proven stopped) arrive as runtime state.
  const actions = runtimeActions(runtime);
  handle('archive:prepare-runtime', (...args) => { noArguments(args); actions.prepare(); });
  handle('archive:retry-runtime', (...args) => { noArguments(args); actions.retry(); });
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
  if (smoke) await runSmoke(migration);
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
  const selection = await dialog.showSaveDialog(window, { title: 'Export library catalogue and transcripts', defaultPath: 'mediawell-export.json', filters: [{ name: 'JSON export', extensions: ['json'] }] });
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

async function runSmoke(migration) {
  const { smokeArchiveWindow } = require('./archive-smoke.cjs');
  try {
    const result = await smokeArchiveWindow({ window, runtime, mediaWindows, sharedShell, mode: smokeMode, packaged: app.isPackaged, support: locations.support, migration });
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
