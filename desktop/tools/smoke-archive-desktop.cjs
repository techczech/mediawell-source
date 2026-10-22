'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');

async function smoke() {
  const args = process.argv.slice(2);
  const mode = args.find(arg => ['bootstrap', 'engine', 'recovery'].includes(arg)) || 'bootstrap';
  const appIndex = args.indexOf('--app');
  const root = path.resolve(__dirname, '../..');
  let executable;
  let electronArgs;
  if (appIndex !== -1) {
    const bundle = args[appIndex + 1];
    if (!bundle || !path.isAbsolute(bundle) || !bundle.endsWith('.app')) throw new Error('--app requires the absolute path to the real packaged Archive Search.app.');
    executable = path.join(bundle, 'Contents/MacOS/Archive Search');
    electronArgs = [];
  } else {
    executable = require(path.join(root, 'node_modules/electron'));
    electronArgs = [root];
  }
  const smokeRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-search-smoke-'));
  const child = spawn(executable, [...electronArgs, '--smoke-test'], {
    cwd: root,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '', ARCHIVE_SEARCH_SMOKE_ROOT: smokeRoot, ARCHIVE_SEARCH_SMOKE_MODE: mode },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const timer = setTimeout(() => child.kill('SIGTERM'), 16 * 60_000);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => { output += chunk; });
  // Never forward unredacted engine or Electron diagnostics into logs.
  child.stderr.resume();
  const exit = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  }).finally(() => clearTimeout(timer));
  const line = output.split('\n').find(line => line.startsWith('ARCHIVE_SMOKE_RESULT '));
  if (!line) throw new Error(`Hidden Electron smoke produced no structured result (exit ${exit.code}, signal ${exit.signal}). Isolated state retained at ${smokeRoot}`);
  const result = JSON.parse(line.slice('ARCHIVE_SMOKE_RESULT '.length));
  if (!result.ok || exit.code !== 0) throw new Error(`Hidden Electron smoke failed: ${result.error || `exit ${exit.code}`} (${output.split('\n').filter(line=>line.startsWith('ARCHIVE_SMOKE_STAGE ')).at(-1) || 'no stage'}). Isolated state retained at ${smokeRoot}`);
  for (const pid of result.childPids || []) {
    try { process.kill(pid, 0); throw new Error('An owned engine process survived application quit.'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  await fs.rm(smokeRoot, { recursive: true, force: true });
  process.stdout.write(`${JSON.stringify({ ...result, processCleanup: true })}\n`);
}

smoke().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
