'use strict';
// Renders the locked MediaWell logo B (web/src/assets/mediawell-stacked-frames.svg, from
// docs/design/2026-10-22-mediawell-main-window/logo-options.html) into the macOS icon set
// and icon.icns. Run with Electron: `electron desktop/tools/generate-mediawell-icons.cjs`.
// A hidden, sandboxed window draws the vector on a canvas; nothing is fetched or shown.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '../..');
const source = path.join(root, 'web/src/assets/mediawell-stacked-frames.svg');
const output = path.join(root, 'desktop/packaging');
const SIZES = [16, 32, 64, 128, 256, 512, 1024];
const ICONSET = [[16, 1], [16, 2], [32, 1], [32, 2], [128, 1], [128, 2], [256, 1], [256, 2], [512, 1], [512, 2]];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

async function render() {
  app.dock?.hide();
  const svg = await fs.readFile(source);
  const window = new BrowserWindow({ show: false, width: 64, height: 64, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, offscreen: true } });
  await window.loadURL('data:text/html,<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; script-src \'unsafe-inline\'">');
  const pngs = await window.webContents.executeJavaScript(`(async () => {
    const image = new Image();
    image.src = 'data:image/svg+xml;base64,${svg.toString('base64')}';
    await image.decode();
    const result = {};
    for (const size of ${JSON.stringify(SIZES)}) {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = size;
      const context = canvas.getContext('2d');
      context.imageSmoothingQuality = 'high';
      context.drawImage(image, 0, 0, size, size);
      result[size] = canvas.toDataURL('image/png').split(',')[1];
    }
    return result;
  })()`);
  window.destroy();
  const iconset = path.join(output, 'MediaWell.iconset');
  await fs.rm(iconset, { recursive: true, force: true });
  await fs.mkdir(path.join(output, 'icons'), { recursive: true });
  await fs.mkdir(iconset);
  const files = {};
  for (const size of SIZES) {
    const bytes = Buffer.from(pngs[size], 'base64');
    const name = `icons/mediawell-${size}.png`;
    await fs.writeFile(path.join(output, name), bytes);
    files[name] = sha(bytes);
  }
  for (const [size, scale] of ICONSET) {
    await fs.copyFile(path.join(output, `icons/mediawell-${size * scale}.png`), path.join(iconset, `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`));
  }
  execFileSync('/usr/bin/iconutil', ['-c', 'icns', iconset, '-o', path.join(output, 'icon.icns')]);
  await fs.rm(iconset, { recursive: true });
  files['icon.icns'] = sha(await fs.readFile(path.join(output, 'icon.icns')));
  const provenance = { source: 'web/src/assets/mediawell-stacked-frames.svg', design: 'docs/design/2026-10-22-mediawell-main-window/logo-options.html (option B, locked)',
    sourceSha256: sha(svg), renderer: `Electron ${process.versions.electron} canvas`, packer: '/usr/bin/iconutil', files };
  await fs.writeFile(path.join(output, 'provenance-mediawell-icon.json'), JSON.stringify(provenance, null, 2) + '\n');
  process.stdout.write(JSON.stringify(provenance) + '\n');
}

// A temporary profile in the project's .build folder, removed afterwards: never the default Electron profile.
require('node:fs').mkdirSync(path.join(root, '.build'), { recursive: true });
const profile = require('node:fs').mkdtempSync(path.join(root, '.build/icon-profile-'));
app.setPath('userData', profile);
app.setPath('sessionData', profile);
// Closing the drawing window must not end the app before the files are written.
app.on('window-all-closed', () => {});
const done = code => { require('node:fs').rmSync(profile, { recursive: true, force: true }); app.exit(code); };
app.whenReady().then(render).then(() => done(0), error => { process.stderr.write(`${error.message}\n`); done(1); });
