'use strict';
// Release journeys for the hidden packaged-app check (archive-smoke.cjs). Each runs in the
// real app against an isolated synthetic support root and uses the shipped seams: the
// typed content CLI over its socket, the renderer, native commands and Settings. Only the
// synthetic bundled teaching media are imported. Results carry identifiers and counts,
// never media or text beyond short synthetic labels.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check, timeout, what) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await Promise.race([check(), delay(5000).then(() => undefined)]);
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}.`);
    await delay(500);
  }
}

// The shipped CLI, run by this app's own executable as Node, against the smoke support only.
function cli(support, args, timeout = 120_000) {
  const script = path.join(require('electron').app.getAppPath(), 'desktop/mediawell-cli.mjs');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args, ...(args[0] === 'content' ? ['--json'] : [])], {
      env: { ELECTRON_RUN_AS_NODE: '1', MEDIAWELL_SUPPORT: support, PATH: '/usr/bin:/bin', HOME: path.dirname(support), LANG: 'en_GB.UTF-8' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    child.stdout.setEncoding('utf8').on('data', d => { out += d; });
    child.stderr.setEncoding('utf8').on('data', d => { err += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.once('error', reject);
    child.once('exit', code => {
      clearTimeout(timer);
      let json = null;
      try { json = JSON.parse(out.trim().split('\n').at(-1)); } catch {}
      resolve({ code, json, out, error: err.trim().slice(0, 300) });
    });
  });
}
async function content(support, ...args) {
  const result = await cli(support, ['content', ...args]);
  if (result.code !== 0) throw new Error(`content ${args[0]} failed: ${result.error}`);
  return result.json;
}

// The three synthetic bundled media, copied under new names outside application support.
async function syntheticMedia(root) {
  const { app } = require('electron');
  const assets = app.isPackaged ? path.join(process.resourcesPath, 'teaching-example') : path.join(__dirname, 'teaching-example');
  const folder = path.join(root, 'synthetic-media');
  await fs.mkdir(folder, { mode: 0o700 });
  const seed = JSON.parse(await fs.readFile(path.join(assets, 'manifest-teaching-example.json'), 'utf8'));
  for (const file of seed.files) await fs.copyFile(path.join(assets, file.name), path.join(folder, file.name.replace(/^synthetic-/, 'smoke-')));
  return folder;
}

async function importMedia(support, folder) {
  const preview = await content(support, 'import-preview', '--path', folder);
  const confirmation = preview.confirmation_id || preview.result?.confirmation_id;
  assert.ok(confirmation, 'The import review returns a confirmation.');
  await content(support, 'import-confirm', confirmation);
  return waitFor(async () => { const library = await content(support, 'library'); const rows = library.sources || library.items || library; return Array.isArray(rows) && rows.length >= 3 && rows; }, 120_000, 'confirmed import');
}

function mediaChecks(rows) {
  const kinds = Object.fromEntries(rows.map(row => [row.media_kind, row]));
  assert.deepEqual(Object.keys(kinds).sort(), ['audio', 'image', 'video']);
  assert.equal(kinds.image.duration, null, 'A still image has no playback duration.');
  assert.ok(kinds.image.width > 0 && kinds.image.height > 0, 'A still image keeps its dimensions.');
  assert.ok(kinds.audio.duration > 0 && kinds.video.duration > 0);
  return Object.fromEntries(Object.entries(kinds).map(([kind, row]) => [kind, { id: row.id, duration: row.duration, width: row.width ?? null, height: row.height ?? null }]));
}

async function views(window, count) {
  const js = code => window.webContents.executeJavaScript(code);
  window.webContents.send('mediawell:command', 'view-library');
  await waitFor(() => js("!!document.querySelector('.mw-app.mw-view-library')"), 15_000, 'library view');
  await waitFor(() => js(`document.querySelectorAll('.recording-row').length === ${count}`), 60_000, 'library rows');
  const seen = {};
  for (const view of ['research', 'media', 'library']) {
    window.webContents.send('mediawell:command', `view-${view}`);
    await waitFor(() => js(`!!document.querySelector('.mw-app.mw-view-${view}')`), 15_000, `${view} view`);
    seen[view] = await js(`({ heading: document.querySelector('.mw-view-heading')?.textContent?.slice(0, 80) || '', text: document.body.innerText.length })`);
  }
  return seen;
}

async function journeys({ window, runtime, sharedShell, support, root }) {
  const { Menu } = require('electron');
  const js = code => window.webContents.executeJavaScript(code);
  const report = {};
  const rows = await importMedia(support, await syntheticMedia(root));
  report.media = mediaChecks(rows);
  report.views = await views(window, 3);
  // One Settings window, opened twice; rebinding changes the native menu accelerator.
  sharedShell.host.openSettingsWindow();
  const settings = await waitFor(() => sharedShell.host.settingsWindow(), 30_000, 'Settings window');
  sharedShell.host.openSettingsWindow('storage');
  await waitFor(() => settings.webContents.executeJavaScript(
    "document.querySelector('[data-part=kept-storage] [role=status]')?.textContent === '0 folders, 0 bytes, in MultiWell storage on this Mac.'"
  ), 30_000, 'Storage in Settings');
  sharedShell.host.openSettingsWindow('shortcuts');
  await delay(1000);
  assert.equal(sharedShell.host.settingsWindow(), settings, 'Opening Settings again reuses its window.');
  assert.equal(settings.isDestroyed(), false);
  assert.equal(settings.isVisible(), false, 'Hidden checks never show Settings.');
  assert.equal((await sharedShell.store.rebind('refresh', '⌘⌥G')).ok, true);
  await delay(500);
  const find = items => items.flatMap(item => [item, ...(item.submenu ? find(item.submenu.items) : [])]);
  const refresh = find(Menu.getApplicationMenu().items).find(item => item.label === 'Refresh archive coverage');
  assert.match(String(refresh?.accelerator), /(?:Cmd|Command|CmdOrCtrl).*Alt.*G|Alt.*(?:Cmd|Command).*G/, 'The effective shortcut reaches the native menu.');
  report.settings = { singleWindow: true, menuAccelerator: String(refresh.accelerator) };
  sharedShell.host.settingsWindow()?.destroy();
  const setting = await cli(support, ['settings', 'get', 'dimensions', '--json']);
  assert.equal(setting.code, 0, 'The settings CLI reads the shared store.');
  // Get started: open and remove the synthetic example through the typed content seam.
  const opened = await content(support, 'teaching', 'open');
  assert.equal(opened.example ?? opened.state?.example, 'open');
  // A project switch reloads the renderer into its Browse opening view.
  await waitFor(() => runtime.state.status === 'ready' && js("!!document.querySelector('.mw-app')"), 120_000, 'example renderer');
  await views(window, 3);
  const exampleRows = await content(support, 'library');
  const removed = await content(support, 'teaching', 'remove');
  assert.equal(removed.example ?? removed.state?.example, 'removed');
  await waitFor(async () => runtime.state.status === 'ready' && (await content(support, 'library')).length === 3, 120_000, 'library after example');
  await content(support, 'teaching', 'hide');
  report.teaching = { opened: true, exampleSources: (exampleRows.sources || exampleRows).length, removed: true, hidden: true };
  // Original media through the authenticated popup path, and refused requests.
  const external = await js(`fetch('https://example.invalid/').then(() => 'reached', () => 'blocked')`);
  assert.equal(external, 'blocked', 'The renderer cannot reach external hosts.');
  const wrongToken = await fetch(`${runtime.origin}/api/desktop/state`, { headers: { Authorization: 'Bearer ' + '0'.repeat(64), Origin: runtime.origin }, redirect: 'error' });
  assert.equal(wrongToken.status, 401, 'A wrong bearer token is refused.');
  report.refusals = { externalRequest: 'blocked', wrongToken: wrongToken.status };
  return report;
}

async function restart({ window, sharedShell, support }) {
  const rows = await content(support, 'library');
  const report = { media: mediaChecks(rows.sources || rows), views: await views(window, 3) };
  const state = await content(support, 'teaching', 'state');
  assert.equal(state.example, 'removed', 'Get started remembers the removed example across a restart.');
  assert.equal(sharedShell.store.view().settings.getStartedVisible, false, 'The hidden Get started button stays hidden.');
  assert.equal(sharedShell.store.view().keys.refresh, '⌘⌥G', 'The rebinding survives a restart.');
  report.teaching = { example: state.example, visible: false };
  return report;
}

// A synthetic Archive Search folder copied at first start, checked before any engine.
async function migration({ sharedShell, support, migration: outcome }) {
  assert.equal(outcome.outcome, 'migrated');
  const receipt = JSON.parse(await fs.readFile(path.join(support, 'migration-archive-search.json'), 'utf8'));
  assert.deepEqual(receipt.notCopied, ['cache', 'models', 'runtime']);
  const view = sharedShell.store.view();
  assert.equal(view.settings.dark, true);
  assert.equal(view.settings.dimensions, 256);
  assert.equal(view.keys.refresh, '⌘⌥G');
  const teaching = await sharedShell.teaching.state();
  assert.equal(teaching.example, 'open');
  const slots = await sharedShell.slots.list();
  assert.equal(slots.find(slot => slot.id === 'remote_token').status, 'problem', 'A copied key is not claimed without its native cipher.');
  const cliSetting = await cli(support, ['settings', 'get', 'dimensions', '--json']);
  assert.equal(cliSetting.code, 0);
  assert.match(cliSetting.out, /256/);
  return { receipt: { files: receipt.files, credentialEnvelopes: receipt.credentialEnvelopes, catalogues: receipt.catalogues, teachingRetargeted: receipt.teachingRetargeted }, settings: true, teaching: teaching.example, keyStatus: 'problem' };
}

async function migratedEngine({ runtime, support }) {
  const recordings = await (await runtime.request('/api/recordings')).json();
  const ids = recordings.map(row => row.id).sort();
  assert.deepEqual(ids, ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'cccccccccccccccccccccccccccccccc', 'dddddddddddddddddddddddddddddddd']);
  const image = recordings.find(row => row.media_kind === 'image');
  assert.equal(image.duration, null);
  const results = await content(support, 'results');
  const list = results.results || results;
  assert.ok(list.length > 0, 'Saved research survives the move.');
  const research = [];
  for (const item of list) {
    const saved = await content(support, 'result', item.id);
    const checks = [];
    for (const evidence of (saved.evidence || []).slice(0, 4)) {
      const live = await content(support, 'evidence', saved.id, evidence.id);
      checks.push(live.current === true);
    }
    // Relocated evidence (copied frames, external originals) is still current.
    assert.equal(saved.state, 'complete', 'The fixture research is a complete engine result.');
    assert.ok(checks.length && checks.every(Boolean), 'Relocated research evidence must stay current.');
    research.push({ id: saved.id, state: saved.state, evidenceChecked: checks.length, current: checks.every(Boolean) });
  }
  return { recordings: ids, imageDuration: image.duration, research };
}

module.exports = { journeys, restart, migration, migratedEngine, cli, content, importMedia, mediaChecks, syntheticMedia, waitFor };
