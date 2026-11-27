'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

async function checkShellSyntax(root) {
  const checked = [];
  async function visit(directory) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(filename);
      else if (/\.(cjs|mjs|js)$/.test(entry.name)) {
        const result = spawnSync(process.execPath, ['--check', filename], { encoding: 'utf8' });
        if (result.error || result.status !== 0) throw new Error(`Syntax check failed for ${path.relative(root, filename)}: ${result.error?.message || result.stderr}`);
        checked.push(path.relative(root, filename));
      }
    }
  }
  await visit(path.join(root, 'desktop'));
  await visit(path.join(root, 'shared'));
  return checked;
}

async function main() {
  const root = path.resolve(__dirname, '../..');
  await checkShellSyntax(root);
  await fs.mkdir(path.join(root, '.build'), { recursive: true });
  const state = await fs.mkdtemp(path.join(root, '.build/e-'));
  let child;
  try {
    const { build } = await import('../../web/node_modules/esbuild/lib/main.js');
    await build({ entryPoints: [path.join(root, 'web/src/archive-desktop.test.tsx')], outfile: path.join(state, 'browser-fixture.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', minify: true, define: { 'process.env.NODE_ENV': '"production"' }, conditions: ['browser', 'style'] });
    await fs.writeFile(path.join(state, 'browser-fixture.html'), '<!doctype html><html><head><meta charset="UTF-8"><link rel="stylesheet" href="/browser-fixture.css"></head><body><div id="root"></div><script src="/browser-fixture.js"></script></body></html>');
    child = spawn(require('electron'), [path.join(root, 'desktop/tests/mediawell-shell.electron.cjs')], { cwd: root,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '', MEDIAWELL_SHELL_TEST_ROOT: state }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', errors = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-2000); });
    const timer = setTimeout(() => child.kill('SIGTERM'), 90_000);
    const { code, signal } = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    }).finally(() => clearTimeout(timer));
    const result = output.split('\n').find(line => line.startsWith('MEDIAWELL_SHELL_TEST '));
    for (const line of output.split('\n').filter(line => line.startsWith('MEDIAWELL_SHELL_SKIP '))) process.stdout.write(line + '\n');
    if (!result || code !== 0) throw new Error(`Hidden shell test exited ${signal || code}.\n${result || 'No structured result.'}\n${errors}`);
    process.stdout.write(result + '\n');
  } finally { if (child && child.exitCode === null) child.kill('SIGKILL'); await fs.rm(state, { recursive: true, force: true }); }
}
if (require.main === module) main().catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
module.exports = { checkShellSyntax };
