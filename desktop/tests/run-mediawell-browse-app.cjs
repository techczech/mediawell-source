'use strict';
// Builds the synthetic browse fixture and runs it in a hidden Electron window. Everything lives
// under the repository's .build/repairs folder and is removed afterwards.
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
async function main() {
  const base = path.join(root, '.build/repairs');
  const shots = process.env.MEDIAWELL_BROWSE_SCREENS || path.join(base, 'screens-app');
  await fs.mkdir(shots, { recursive: true });
  const scratch = await fs.mkdtemp(path.join(base, 'ui-'));
  const webSrc = process.env.MEDIAWELL_WEB_SRC ? path.resolve(process.env.MEDIAWELL_WEB_SRC) : path.join(root, 'web/src');
  let child;
  try {
    const { build } = await import('../../web/node_modules/esbuild/lib/main.js');
    await build({ entryPoints: [path.join(webSrc, 'mediawell-browse-app.test.tsx')], outfile: path.join(scratch, 'fixture.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', minify: true,
      alias: { react: path.join(root, 'web/node_modules/react'), 'react-dom': path.join(root, 'web/node_modules/react-dom') }, define: { 'process.env.NODE_ENV': '"production"' }, conditions: ['browser', 'style'], nodePaths: [path.join(root, 'web/node_modules')], logLevel: 'silent' });
    await fs.writeFile(path.join(scratch, 'index.html'), '<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>');
    child = spawn(require('electron'), [path.join(root, 'desktop/tests', 'mediawell-browse-app.electron.cjs')], { cwd: root,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '', MEDIAWELL_BROWSE_TEST_ROOT: scratch, MEDIAWELL_BROWSE_SCREENS: shots, MEDIAWELL_BROWSE_MODULE: process.env.MEDIAWELL_BROWSE_MODULE || '' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', errors = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { errors += chunk; });
    const timeout = setTimeout(() => child.kill('SIGTERM'), 240_000);
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); }).finally(() => clearTimeout(timeout));
    process.stdout.write(output);
    if (code !== 0 || !output.includes('MEDIAWELL_REPAIRS ')) throw new Error('Hidden browse test failed: ' + code + '\n' + errors);
  } finally { if (child && child.exitCode === null) child.kill('SIGKILL'); await fs.rm(scratch, { recursive: true, force: true }); }
}
main().catch(error => { process.stderr.write(error.stack + '\n'); process.exitCode = 1; });
