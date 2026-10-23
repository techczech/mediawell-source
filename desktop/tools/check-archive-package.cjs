'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

async function inspectTree(root, current = root) {
  const files = [];
  for (const entry of await fs.readdir(current, { withFileTypes: true })) {
    // These are excluded by the runtime copy filter before they reach the app.
    if (entry.name === '__pycache__' || entry.name === '.DS_Store' || entry.name.endsWith('.pyc')) continue;
    const filename = path.join(current, entry.name);
    const relative = path.relative(root, filename);
    if (/^(?:\.env(?:\..*)?|\.data|\.venv|node_modules|__pycache__|\.git|\.DS_Store|\.cache|credentials?)$/i.test(entry.name) || /\.(?:pyc|key|sqlite3?)$/i.test(entry.name)) throw new Error(`Unshippable resource: ${relative}`);
    if (entry.name.endsWith('.pem') && (await fs.readFile(filename, 'utf8')).includes('PRIVATE KEY')) throw new Error(`Private key in resource: ${relative}`);
    if (entry.isSymbolicLink()) {
      const actual = await fs.realpath(filename);
      if (actual !== root && !actual.startsWith(`${root}${path.sep}`)) throw new Error(`Resource symlink escapes staging: ${relative}`);
    } else if (entry.isDirectory()) files.push(...await inspectTree(root, filename));
    else files.push(relative);
  }
  return files;
}

async function beforePack(context) {
  const root = context.packager.projectDir;
  const resources = path.join(root, 'desktop/resources');
  const files = await inspectTree(resources);
  await inspectTree(path.join(root, 'desktop/dist'));
  for (const file of ['settings.html', 'mediawell-settings-preload.cjs', 'mediawell-settings-window.js', 'mediawell-settings-window.css']) await fs.access(path.join(root, 'desktop/dist', file));
  for (const file of ['runtime/python/bin/python3', 'runtime/bin/uv', 'runtime/bin/ffmpeg', 'runtime/bin/ffprobe', 'engine/rag_worker/api.py', 'engine/web/dist/index.html', 'engine/requirements-desktop.txt']) await fs.access(path.join(resources, file));
  const runtimeFiles = files.filter(file => file.startsWith(`runtime${path.sep}`));
  if (!runtimeFiles.some(file => /licen[cs]e|copying/i.test(file))) throw new Error('Bundle the runtime licences before packaging.');
  for (const file of ['notice-archive-desktop.md', 'electron-LICENSE', 'electron-LICENSES.chromium.html', 'report-archive-dependencies.json']) await fs.access(path.join(root, 'desktop/packaging', file));
  const artifact = JSON.parse(await fs.readFile(path.join(root, 'desktop/packaging/report-archive-electron-artifact.json'), 'utf8'));
  if (artifact.version !== require(path.join(root, 'package.json')).devDependencies.electron || !/^[a-f0-9]{64}$/.test(artifact.sha256)) throw new Error('Run the checksum-verified Electron download before packaging.');
}

module.exports = { beforePack, inspectTree };
