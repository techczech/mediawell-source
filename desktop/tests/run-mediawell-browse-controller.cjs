'use strict';
// Bundles the hook-level controller scenarios and runs them in a hidden Electron window. Scratch and
// profile live under the repository's .build/repairs folder and are removed afterwards.
// MEDIAWELL_WEB_SRC points the same scenarios at another web/src folder (the before-copy red run).
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
async function main() {
  const base = path.join(root, '.build/repairs');
  await fs.mkdir(base, { recursive: true });
  const scratch = await fs.mkdtemp(path.join(base, 'ctl-'));
  const webSrc = process.env.MEDIAWELL_WEB_SRC ? path.resolve(process.env.MEDIAWELL_WEB_SRC) : path.join(root, 'web/src');
  let child;
  try {
    const { build } = await import('../../web/node_modules/esbuild/lib/main.js');
    await build({ entryPoints: [path.join(webSrc, 'mediawell-browse-controller.test.tsx')], outfile: path.join(scratch, 'fixture.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', minify: false,
      alias: { react: path.join(root, 'web/node_modules/react'), 'react-dom': path.join(root, 'web/node_modules/react-dom') },
      define: { 'process.env.NODE_ENV': '"production"' }, nodePaths: [path.join(root, 'web/node_modules')], logLevel: 'silent' });
    await fs.writeFile(path.join(scratch, 'index.html'), '<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body><div id="root"></div><script src="fixture.js"></script></body></html>');
    child = spawn(require('electron'), [path.join(root, 'desktop/tests/mediawell-browse-controller.electron.cjs')], { cwd: root,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '', MEDIAWELL_CONTROLLER_ROOT: scratch }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', errors = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { errors += chunk; });
    const timeout = setTimeout(() => child.kill('SIGTERM'), 120_000);
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); }).finally(() => clearTimeout(timeout));
    process.stdout.write(output);
    if (code !== 0) throw new Error('Controller scenarios failed: ' + code + '\n' + errors);
  } finally { if (child && child.exitCode === null) child.kill('SIGKILL'); await fs.rm(scratch, { recursive: true, force: true }); }
}
main().catch(error => { process.stderr.write(error.stack + '\n'); process.exitCode = 1; });
