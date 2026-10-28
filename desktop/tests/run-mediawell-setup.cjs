'use strict';
// Hidden Electron journey test for Processing setup. Synthetic backend only: no download,
// install, installed app, personal library or user-visible window. Everything under .build.
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
async function main() {
  await fs.mkdir(path.join(root, '.build/mediawell-setup-views'), { recursive: true });
  const scratch = await fs.mkdtemp(path.join(root, '.build/mw-setup-'));
  let child;
  try {
    const { build } = await import('../../web/node_modules/esbuild/lib/main.js');
    await build({ entryPoints: [path.join(root, 'web/src/mediawell-setup.test.tsx')], outfile: path.join(scratch, 'fixture.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', minify: true, define: { 'process.env.NODE_ENV': '"production"' }, conditions: ['browser', 'style'] });
    await fs.writeFile(path.join(scratch, 'index.html'), '<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>');
    child = spawn(require('electron'), [path.join(root, 'desktop/tests/mediawell-setup.electron.cjs')], { cwd: root, env: { ...process.env, ELECTRON_RUN_AS_NODE: '', MEDIAWELL_SETUP_TEST_ROOT: scratch }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', errors = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { errors += chunk; });
    const timeout = setTimeout(() => child.kill('SIGTERM'), 120_000);
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); }).finally(() => clearTimeout(timeout));
    process.stdout.write(output);
    if (code !== 0 || !output.includes('MEDIAWELL_SETUP_TEST ')) throw new Error('Hidden setup test failed: ' + code + '\n' + errors);
  } finally { if (child && child.exitCode === null) child.kill('SIGKILL'); await fs.rm(scratch, { recursive: true, force: true }); }
}
main().catch(error => { process.stderr.write(error.stack + '\n'); process.exitCode = 1; });
