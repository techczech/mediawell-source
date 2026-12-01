import path from 'node:path';
import { lstat } from 'node:fs/promises';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { installSettingsWith, SafeStorageSlots } from '@app-patterns/settings-electron';
import { chordFromEvent } from '@app-patterns/commands';
import { registry, menus, values, schema } from '../shared/mediawell-shell.mjs';
import { openMediaWellSettings, inferenceChangeProblem, recordCredentialMigration, pinOllamaProbe, getStartedVisibility } from './mediawell-settings.mjs';
import { migrateEngineCredentials, privateSlots } from './mediawell-credentials.mjs';
import { startContentBroker, ContentAccessUnavailable } from './mediawell-content.mjs';
import { saveResearch } from './mediawell-research.cjs';
import { startSettingsBroker } from './mediawell-settings-broker.mjs';
import { openTeaching } from './mediawell-teaching.mjs';
import { bindBrowseOwner, BrowseRefused, createBrowseAuthority, engineJson, installBrowseIpc } from './mediawell-browse.mjs';
import { createVaultAuthority, installVaultIpc } from './mediawell-vaults.mjs';
import { createTaskAuthority, installTaskIpc } from './mediawell-tasks.mjs';
import { createKeychain, createModelKeys, installModelIpc, modelAccess, noKeychain } from './mediawell-model-keys.mjs';

import { createTranskribus } from './mediawell-transkribus.mjs';
import polyscriptor from './archive-polyscriptor.cjs';

export async function installMediaWellShell({ electron, mainWindow, runtime, support, hidden, validateMain, teachingAssets = null, beforeProjectSwitch = () => {} }) {
  const { app, BrowserWindow, ipcMain, session, safeStorage } = electron;
  let host;
  // Headless content access is optional: its refusal is reported, not fatal.
  let contentAccess = { available: false, detail: 'Content access is starting.' };
  const snapshot = () => ({ ...store.view(), version: app.getVersion(), contentAccess: { ...contentAccess } });
  let store;
  store = await openMediaWellSettings({ support, version: app.getVersion(), watch: false, onChange: () => {
    if (!store) return;
    host?.storeChanged();
    if (!mainWindow.isDestroyed()) mainWindow.webContents.send('mediawell:shell-changed', snapshot());
  } });
  const slotOptions = { dir: path.join(support, 'keys'), root: support, cipher: safeStorage, slots: [{ id: 'remote_token', label: 'Worker credential' }, { id: 'ollama_token', label: 'Ollama server credential (optional)' }] };
  const slots = new SafeStorageSlots(slotOptions);
  try {
    await migrateEngineCredentials(support, slots, () => recordCredentialMigration(support, app.getVersion()), () => new SafeStorageSlots(slotOptions));
    await store.reload();
  } catch (error) { await store.close(); throw error; }
  const broker = await startSettingsBroker(store, slots);
  runtime.settingsBroker = broker;
  const visibility = getStartedVisibility(store, support, app.getVersion());
  // The example is optional: if its records cannot be opened safely the library
  // still starts, and Get started reports that the example is unavailable.
  let teaching = null;
  if (teachingAssets) {
    try { teaching = await openTeaching({ support, assets: teachingAssets, runtime, visibility, beforeSwitch: () => beforeProjectSwitch() }); }
    catch { process.stderr.write('MultiWell: Get started records are unavailable.\n'); }
  }
  // Processing setup backend (mediawell-runtime-setup.mjs). Optional like content access:
  // without it the library still opens on its current runtime.
  let runtimeSetup = null;
  try {
    const { createRuntimeSetup } = await import('./mediawell-runtime-setup.mjs');
    // A vault task's preparation reads that task through main's task authority below (`tasks`, created once the
    // vaults are); nothing reaches setup before then, because the window and content broker start later.
    runtimeSetup = await createRuntimeSetup({ runtime, support, settings: () => values(store.view()), teaching, beforeSwitch: () => beforeProjectSwitch(),
      vaultTasks: { preparationTask: (vaultId, taskId) => tasks.preparationTask(vaultId, taskId) } });
    runtimeSetup.on('changed', state => { if (!mainWindow.isDestroyed()) mainWindow.webContents.send('mediawell:runtime-setup-changed', state); });
  } catch { process.stderr.write('MultiWell: runtime preparation is unavailable.\n'); }
  // Dialogs, saves and content commands hold the active-project lease; with runtime setup
  // available that lease also excludes a runtime activation.
  const leased = work => runtimeSetup ? runtimeSetup.lease.guard(work) : teaching ? teaching.guard(work) : work();
  // Folder browsing: native grants from the window's dialog or the CLI's explicit folder,
  // under the same active-project lease; reads take issued references only.
  const browse = createBrowseAuthority({ runtime, dialog: electron.dialog, window: mainWindow, leased, beforeRestart: () => beforeProjectSwitch() });
  bindBrowseOwner({ contents: mainWindow.webContents, authority: browse });
  // Vaults and their remembered folders. The window's only way in; the content broker has none.
  const vaults = createVaultAuthority({ runtime, support, dialog: electron.dialog, window: mainWindow, leased, beforeRestart: () => beforeProjectSwitch() });
  bindBrowseOwner({ contents: mainWindow.webContents, authority: vaults });
  const sweepKeptCopies = () => { void vaults.sweepKeptCopies(); };
  runtime.on('state', sweepKeptCopies);
  sweepKeptCopies();
  // Tasks in an open vault, and the schedules that start them. The window names a vault; main says where it is.
  const tasks = createTaskAuthority({ runtime, vaults, leased, dialog: electron.dialog, window: mainWindow, powerMonitor: electron.powerMonitor, idleSeconds: () => electron.powerMonitor.getSystemIdleTime() });
  tasks.startSchedule();
  // Keys for the external services, in the Keychain. Hidden tests never reach the Keychain.
  const keychain = hidden ? noKeychain : createKeychain();
  const modelKeys = createModelKeys({ keychain, runtime });
  broker.servePolyscriptorKeys(polyscriptor.polyscriptorKey(keychain));
  const modelPolicy = modelAccess({ keys: modelKeys, vaults });
  broker.serveModels(modelPolicy);
  const transkribus = createTranskribus({
    keychain, enabled: !hidden && process.env.MULTIWELL_TRANSKRIBUS_LIVE === '1',
    allowedVault: async id => (await modelPolicy(id, 'read-text-policy')).revision,
  });
  broker.serveTranskribus(transkribus.broker);
  let contentBroker = null;
  try {
    contentBroker = await startContentBroker({ support, runtime, teaching, setup: runtimeSetup, browse, tasks });
    contentAccess = { available: true };
  } catch (error) {
    // Settings, credential and data guards above remain fatal. Only the optional
    // CLI endpoint is withdrawn; its reason is fixed text without paths.
    contentAccess = { available: false, detail: 'Headless content access is unavailable: ' + (error instanceof ContentAccessUnavailable ? error.message : 'it could not start safely.') };
    process.stderr.write('MultiWell: ' + contentAccess.detail + '\n');
  }
  const settingsPage = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dist/settings.html');
  const settingsURL = pathToFileURL(settingsPage).href;
  const settingsSession = session.fromPartition(`mediawell-settings-${process.pid}`);
  settingsSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  settingsSession.setPermissionCheckHandler(() => false);
  settingsSession.on('will-download', event => event.preventDefault());
  const assetRoot = path.dirname(settingsPage) + path.sep;
  settingsSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    let allowed = false;
    try { allowed = details.url.startsWith('file:') && fileURLToPath(details.url).startsWith(assetRoot); } catch {}
    callback({ cancel: !allowed });
  });
  let context = { selected: false, available: [] };
  const sendCommand = id => {
    if (id === 'desktop-models') { host.openSettingsWindow('models'); return; }
    if (id === 'desktop-add-recognition-api') { host.openSettingsWindow('recognition-api'); return; }
    if (id === 'desktop-add-engine-server') { host.openSettingsWindow('engine-server'); return; }
    if (id === 'settings') { host.openSettingsWindow(); return; }
    if (id === 'export-settings') { void host.exportSettings(); return; }
    if (id === 'import-settings') { host.startImport(); return; }
    if (id === 'desktop-inference') { host.openSettingsWindow('inference'); return; }
    if (id === 'desktop-test') { host.openSettingsWindow('connection'); return; }
    if (id === 'desktop-local') { void store.resetSection('inference'); return; }
    if (!hidden) { mainWindow.show(); mainWindow.focus(); }
    mainWindow.webContents.send('mediawell:command', id);
  };
  class SettingsWindow extends BrowserWindow {
    constructor(options) {
      super({ ...options, webPreferences: { ...options.webPreferences, session: settingsSession, backgroundThrottling: false, webSecurity: true, allowRunningInsecureContent: false } });
    }
  }
  host = installSettingsWith({ ...electron, BrowserWindow: SettingsWindow }, {
    app, appName: 'MultiWell', store, schema: (await import('../shared/mediawell-shell.mjs')).schema,
    registry, menus, slots: privateSlots(slots, () => host?.slotsChanged(), id => { const current = values(store.view()); return id === 'ollama_token' ? { url: current.ollama_url, model: current.ollama_model, digest: current.ollama_digest } : current.remote_url; }, () => inferenceChangeProblem(support)),
    openMain: () => { if (!hidden) { mainWindow.show(); mainWindow.focus(); } }, sendCommand,
    menuContext: () => context, appInfo: { cli: 'mediawell', icon: 'layers' }, extraSections: ['connection', 'models', 'storage', 'engine-server', 'recognition-api'],
    window: { url: settingsURL, preload: path.join(path.dirname(settingsPage), 'mediawell-settings-preload.cjs'), showOnReady: !hidden, title: 'MultiWell Settings' },
  });
  mainWindow.webContents.on('did-start-loading', () => { context = { selected: false, available: [] }; host.rebuildMenu(); });
  // The preload forwards only keys that survived the shared recorder's DOM handler.
  // Resolve synchronously against the current store: no cached recorder/binding state
  // or delayed command can outlive the event, a rebind, or this Settings document.
  const settingsKey = (event, ...args) => {
    event.returnValue = false;
    if (!host.isSettingsWindowSender(event) || args.length !== 1 || typeof args[0] !== 'string' || args[0].length > 20) return;
    const id = registry.commandForChord(registry.bindingsOf(store.view().keys), args[0]);
    if (!['settings', 'cheat', 'export-settings', 'import-settings', 'palette', 'desktop-processing-setup', 'desktop-add-engine-server', 'desktop-add-recognition-api'].includes(id)) return;
    event.returnValue = true;
    sendCommand(id);
  };
  ipcMain.on('mediawell:settings-key', settingsKey);
  const handles = [];
  function handle(channel, validate, fn) {
    ipcMain.handle(channel, (event, ...args) => { validate(event); return fn(...args); }); handles.push(channel);
  }
  const noArgs = args => { if (args.length) throw new TypeError('This action takes no arguments.'); };
  handles.push(...installBrowseIpc({ ipcMain, validateMain, authority: browse }));
  handles.push(...installVaultIpc({ ipcMain, validateMain, authority: vaults }));
  handles.push(...installTaskIpc({ ipcMain, validateMain, authority: tasks }));
  const validateModels = event => { if (!host.isSettingsWindowSender(event)) validateMain(event); };
  handles.push(polyscriptor.installPolyscriptorIpc({ ipcMain, runtime, keychain, engineJson, BrowseRefused, validate: event => {
    if (!host.isSettingsWindowSender(event)) throw new Error('Open Models in Settings.');
  }, changed: () => {
    if (!mainWindow.isDestroyed()) mainWindow.webContents.send('mediawell:models-changed');
  } }));
  handle('mediawell:settings-transkribus', event => {
    if (!host.isSettingsWindowSender(event)) throw new BrowseRefused('Open Models in Settings.');
  }, async (action, input, ...extra) => {
    noArgs(extra);
    const changes = action === 'save' || action === 'disconnect';
    const previous = changes && (await transkribus.settings('list')).connection ? 'connected' : 'missing';
    const value = await transkribus.settings(action, input);
    if (changes) {
      const status = value.connection ? 'connected' : 'missing';
      await store.recordSecret('transkribus_account', previous, status);
      if (!mainWindow.isDestroyed()) mainWindow.webContents.send('mediawell:models-changed');
    }
    return value;
  });
  let lastModelAvailability;
  handle('mediawell:settings-models', event => { if (!host.isSettingsWindowSender(event)) throw new Error('Open Models in Settings.'); }, async (action, id, ...args) => {
    noArgs(args);
    if (!['list', 'download', 'cancel', 'remove'].includes(action) || action !== 'list' && !['transcription', 'embedding', 'generation'].includes(id) || action === 'list' && id !== undefined) throw new TypeError('Invalid model action.');
    const state = await engineJson(await runtime.request(action === 'list' ? '/api/desktop/state' : `/api/desktop/models/${action}`, action === 'list' ? {} : { method: 'POST', body: { id } }));
    // The Settings window and the vault renderer have separate model state. Tell the vault
    // when availability changes, without broadcasting every progress tick.
    const availability = JSON.stringify((state.models ?? []).map(model => [model.id, model.status, model.packages_ready]));
    if (availability !== lastModelAvailability && !mainWindow.isDestroyed()) {
      lastModelAvailability = availability;
      mainWindow.webContents.send('mediawell:models-changed');
    }
    return state;
  });
  let lastRecognitionAvailability;
  handle('mediawell:settings-recognition-models', event => {
    if (!host.isSettingsWindowSender(event)) throw new Error('Open Models in Settings.');
  }, async (action, input, ...args) => {
    noArgs(args);
    const routes = ['list', 'inspect', 'download', 'cancel', 'remove'];
    const keys = action === 'list' ? [] : ['inspect', 'download'].includes(action) ? ['repo', 'revision'] : ['id'];
    if (!routes.includes(action) || (action === 'list'
      ? input !== undefined
      : !input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !keys.includes(key)) ||
        Object.values(input).some(value => typeof value !== 'string' || value.length > 193))) {
      throw new TypeError('Invalid Read text model action.');
    }
    const base = '/api/desktop/recognition-models';
    const answer = await engineJson(await runtime.request(action === 'list'
      ? base : base + '/' + action, action === 'list' ? {} : { method: 'POST', body: input }));
    if (action !== 'inspect') {
      const availability = JSON.stringify(answer.models.map(model => [model.id, model.status, model.packages_ready]));
      if (availability !== lastRecognitionAvailability && !mainWindow.isDestroyed()) {
        lastRecognitionAvailability = availability;
        mainWindow.webContents.send('mediawell:models-changed');
      }
    }
    return answer;
  });
  handles.push(...installModelIpc({ ipcMain, validateMain: validateModels, keys: modelKeys, shelf: async () => ({ services: await modelKeys.list(), ...await engineJson(await runtime.browseControl('model-offers', {})) }) }));
  handle('mediawell:save-research', validateMain, (id, ...args) => {
    noArgs(args); return leased(() => saveResearch({ runtime, dialog: electron.dialog, window: mainWindow, resultId: id }));
  });
  // Renderer revision never grants authority: native validates every request and
  // returns the full committed state; a refusal rejects and changes nothing.
  handle('mediawell:teaching-state', validateMain, (...args) => {
    noArgs(args); if (!teaching) throw new Error('Get started records are unavailable.'); return teaching.state();
  });
  handle('mediawell:teaching-change', validateMain, (request, ...args) => {
    noArgs(args); if (!teaching) throw new Error('Get started records are unavailable.'); return teaching.change(request);
  });
  handle('mediawell:shell-state', validateMain, (...args) => { noArgs(args); return snapshot(); });
  // One typed operation per call; the module validates every field and owns all authority.
  handle('mediawell:runtime-setup', validateMain, (request, ...args) => {
    noArgs(args); if (!runtimeSetup) throw new Error('Runtime preparation is unavailable.'); return runtimeSetup.respond(request);
  });
  handle('mediawell:open-settings', validateMain, (section, ...args) => {
    noArgs(args);
    if (section !== undefined && !['general', 'onboarding', 'appearance', 'search', 'models', 'inference', 'storage', 'shortcuts', 'accounts', 'changes', 'about', 'connection'].includes(section)) throw new TypeError('Unknown Settings section.');
    host.openSettingsWindow(section); return true;
  });
  handle('mediawell:rebind', validateMain, async (id, chord, ...args) => {
    noArgs(args); if (typeof id !== 'string' || typeof chord !== 'string' || chord.length > 20) throw new TypeError('Invalid shortcut.');
    return store.rebind(id, chord);
  });
  handle('mediawell:frame-command', validateMain, (id, ...args) => {
    noArgs(args); if (!['export-settings', 'import-settings', 'desktop-inference', 'desktop-test', 'desktop-local', 'desktop-add-engine-server', 'desktop-add-recognition-api'].includes(id)) throw new TypeError('Unknown desktop command.');
    sendCommand(id);
  });
  handle('mediawell:command-context', validateMain, (next, ...args) => {
    noArgs(args);
    if (!next || typeof next.selected !== 'boolean' || !Array.isArray(next.available) || next.available.length > registry.defs.length || next.available.some(id => !registry.isCommandId(id)) || Object.keys(next).some(key => !['selected', 'available', 'disabled'].includes(key)) || (next.disabled !== undefined && (!next.disabled || typeof next.disabled !== 'object' || Array.isArray(next.disabled) || Object.keys(next.disabled).length > registry.defs.length || Object.entries(next.disabled).some(([id, reason]) => !registry.isCommandId(id) || typeof reason !== 'string' || reason.length > 200)))) throw new TypeError('Invalid command context.');
    context = next; host.rebuildMenu();
  });
  handle('mediawell:kept-storage', event => {
    if (!host.isSettingsWindowSender(event)) throw new Error('Open MultiWell Settings to read kept copy storage.');
  }, (...args) => { noArgs(args); return vaults.keptStorage(); });
  handle('mediawell:kept-storage-remove', event => {
    if (!host.isSettingsWindowSender(event)) throw new Error('Open MultiWell Settings to remove an unregistered kept copy.');
  }, (id, ...args) => { noArgs(args); return vaults.removeUnregisteredCopy(id, host.settingsWindow()); });
  handle('mediawell:test-inference', event => { if (!host.isSettingsWindowSender(event)) throw new Error('Open MultiWell Settings to test the worker.'); }, async (...args) => {
    noArgs(args);
    if (runtime.state.status !== 'ready') return { ok: false, detail: 'Prepare the runtime before testing inference.' };
    try {
      const current = values(store.view());
      const body = Object.fromEntries(Object.entries(current).filter(([key]) => ['inference_mode','remote_url','remote_consent','ollama_url','ollama_model','ollama_digest'].includes(key) || key.endsWith('_route') || key.endsWith('_consent')));
      if (!current.generation_consent && current.generation_route === 'ollama') body.ollama_digest = '';
      const response = await runtime.request('/api/desktop/test-connection', { method: 'POST', body });
      if (!response.ok) throw new Error();
      const result = await response.json();
      const generation = result.roles?.generation;
      // The shared store checks the tested recipient against persisted state
      // inside its own guarded write, after the network probe has finished.
      if (generation?.ok && generation.provider === 'ollama' &&
          typeof generation.digest === 'string' && /^[a-f0-9]{64}$/.test(generation.digest)) {
        const pinned = await pinOllamaProbe(store, current, current.generation_consent ? current.ollama_digest : generation.digest);
        if (!pinned.ok) return { ok: false, detail: pinned.error || 'The tested model identity could not be saved.' };
        const saved = !current.generation_consent && await slots.get('ollama_token');
        if (saved) {
          const credential = JSON.parse(saved);
          if (credential.url === current.ollama_url && credential.model === current.ollama_model && credential.digest === current.ollama_digest) {
            const rebound = await slots.set('ollama_token', JSON.stringify({ ...credential, digest: generation.digest }));
            if (!rebound.ok) return { ok: false, detail: 'The model was verified, but its credential could not be associated. Save its credential again in Accounts and keys.' };
          }
        }
      }
      // Engine messages are fixed recovery text; no credentials enter this response.
      return { ok: result.ok === true, detail: typeof result.detail === 'string' ? result.detail : 'The worker could not be verified.' };
    } catch { return { ok: false, detail: 'The worker could not be verified. Check its address, credential and connection.' }; }
  });
  // Bootstrap has no React command dispatcher. Settings must still open before
  // the managed Python runtime is installed, including on recovery screens.
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || mainWindow.webContents.getURL().startsWith('http')) return;
    const chord = nativeChord(input);
    if (chord && registry.commandForChord(registry.bindingsOf(store.view().keys), chord) === 'settings') { event.preventDefault(); host.openSettingsWindow(); }
  });
  const stopSettingsRefresh = refreshExternalSettings(store, path.join(support, 'preferences', 'settings.json'));
  return { store, host, broker, slots, snapshot, sendCommand, teaching, leased, runtimeSetup, vaults, contentAccess: () => ({ ...contentAccess }),
    close: async (step = () => {}) => {
      await stopSettingsRefresh();
      host.settingsWindow()?.destroy(); host.dispose();
      tasks.stopSchedule();
      runtime.removeListener('state', sweepKeptCopies);
      for (const channel of handles) ipcMain.removeHandler(channel);
      ipcMain.removeListener('mediawell:settings-key', settingsKey);
      await contentBroker?.close(); step('content-closed');
      await runtimeSetup?.close(); step('runtime-setup-closed');
      await broker.close(); step('broker-closed');
      await store.close();
    },
  };
}
// CLI saves atomically replace the file. Directory notifications can be absent
// or arrive before replacement, so check the destination's identity directly.
function refreshExternalSettings(store, filename) {
  let previous;
  let timer;
  let pending;
  let stopped = false;
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => { pending = check(); }, 350).unref();
  };
  async function check() {
    try {
      const stat = await lstat(filename, { bigint: true }).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      const revision = stat ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : null;
      if (!stopped && revision !== previous) {
        await store.reload();
        previous = revision;
      }
    } catch {
      // Retry the check on the next tick. The store owns validation and reporting.
    } finally { schedule(); }
  }
  schedule();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await pending;
  };
}
function nativeChord(input) {
  return chordFromEvent({ code: input.code, metaKey: input.meta, ctrlKey: input.control, altKey: input.alt, shiftKey: input.shift });
}
