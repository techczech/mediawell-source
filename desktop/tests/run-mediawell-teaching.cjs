'use strict';
// Runs the hidden native teaching acceptance in an isolated .build scratch folder
// (profile, application support, engine root, synthetic user media), then deletes it.
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
async function main() {
  const evidence = path.resolve(process.env.MEDIAWELL_TEACHING_EVIDENCE || path.join(root, '.build/mediawell-native-onboarding'));
  if (!evidence.startsWith(path.join(root, '.build') + path.sep)) throw new Error('Evidence must stay inside project .build.');
  await fs.mkdir(evidence, { recursive: true });
  await fs.access(path.join(root, 'web/dist/index.html'));
  await fs.access(path.join(root, '.build/engine-tests/bin/python'));
  const scratch = await fs.mkdtemp(path.join(root, '.build/n-'));
  let child;
  try {
    child = spawn(require('electron'), [path.join(root, 'desktop/tests/mediawell-teaching.electron.cjs')], { cwd: root, env: { ...process.env, ELECTRON_RUN_AS_NODE: '', MEDIAWELL_TEACHING_TEST_ROOT: scratch, MEDIAWELL_NODE: process.execPath, MEDIAWELL_TEACHING_EVIDENCE: evidence }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', errors = '';
    child.stdout.on('data', chunk => { output += chunk; });
    const progress = require('node:fs').createWriteStream(path.join(evidence, 'teaching-hidden-progress.log'));
    child.stderr.on('data', chunk => { errors += chunk; progress.write(String(chunk).split('\n').filter(line => line.startsWith('TEACHING_STEP')).map(line => line + '\n').join('')); });
    const timeout = setTimeout(() => child.kill('SIGKILL'), 480_000);
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); }).finally(() => clearTimeout(timeout));
    const result = output.split('\n').find(line => line.startsWith('MEDIAWELL_TEACHING_TEST '));
    process.stdout.write((result || output) + '\n');
    if (code !== 0 || !result) throw new Error('Hidden teaching test failed: ' + code + '\n' + errors.split('\n').filter(line => !/^\[\d+:/.test(line)).join('\n'));
  } finally {
    if (child && child.exitCode === null) child.kill('SIGKILL');
    await fs.rm(scratch, { recursive: true, force: true });
  }
}
main().catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
