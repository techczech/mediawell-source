'use strict';
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');

function accessible(file, mode = fs.constants.R_OK) {
  try {
    fs.accessSync(path.resolve(root, file), mode);
    return true;
  } catch {
    return false;
  }
}

const missing = [];
if (!accessible('node_modules/@app-patterns/commands/package.json')) {
  missing.push('Desktop npm dependencies. Run npm ci --ignore-scripts.');
}
// Importing Electron's npm entry point can download a missing binary.
const electronRoot = 'node_modules/electron';
const electronPath = `${electronRoot}/path.txt`;
const electronExecutable = 'Electron.app/Contents/MacOS/Electron';
if (!accessible(electronPath) ||
    fs.readFileSync(path.join(root, electronPath), 'utf8').trim() !== electronExecutable ||
    !accessible(`${electronRoot}/dist/${electronExecutable}`, fs.constants.X_OK)) {
  missing.push('Pinned Electron executable. Run npm run desktop:electron.');
}
if (!accessible('web/node_modules/esbuild/package.json')) {
  missing.push('Web npm dependencies. Run npm --prefix web ci --ignore-scripts.');
}
if (!accessible('.venv/bin/python', fs.constants.X_OK)) {
  missing.push('Python test environment. Run uv sync --frozen.');
}

const runtime = 'desktop/resources/runtime';
const tools = ['python/bin/python3', 'bin/uv', 'bin/ffmpeg', 'bin/ffprobe'];
if (!tools.every(tool => accessible(`${runtime}/${tool}`, fs.constants.X_OK)) ||
    !['manifest-runtime.json', 'base-engine/manifest-base-engine.json'].every(file => accessible(`${runtime}/${file}`))) {
  missing.push('Bundled runtime. Stage a matching runtime or run python3 scripts/build_desktop_runtime.py --runtime-only.');
}
const engine = ['requirements-desktop.txt', 'rag_worker/api.py', 'web/dist/index.html'];
if (!engine.every(file => accessible(`desktop/resources/engine/${file}`))) {
  missing.push('Staged engine export. Run npm --prefix web run build, then python3 scripts/build_desktop_runtime.py --engine-only.');
}
const settings = ['settings.html', 'mediawell-settings-preload.cjs', 'mediawell-settings-window.js', 'mediawell-settings-window.css'];
if (!settings.every(file => accessible(`desktop/dist/${file}`))) {
  missing.push('Built desktop Settings bundle. Run npm run desktop:build-shell.');
}
if (missing.length) {
  console.error('Desktop tests need these checkout inputs:');
  for (const item of missing) console.error(`- ${item}`);
  process.exitCode = 1;
} else {
  fs.mkdirSync(path.join(root, '.build'), { recursive: true });
}
