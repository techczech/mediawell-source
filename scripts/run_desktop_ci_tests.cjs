'use strict';

const { spawnSync } = require('node:child_process');
const { readdirSync } = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const directory = 'desktop/tests';
const exclusions = new Map([
  ['mediawell-guided-import.test.cjs', 'hidden Electron guided import'],
  ['mediawell-renderer-preparation.test.cjs', 'hidden Electron preparation'],
  ['mediawell-task-controller.test.cjs', 'hidden Electron task controller'],
  ['mediawell-task-registration-journey.test.cjs', 'hidden Electron Selection and registration'],
  ['mediawell-workspace-context.test.cjs', 'hidden Electron workspace'],
  ['mediawell-browse-gallery.test.cjs', 'real staged base engine'],
  ['mediawell-runtime-engine.test.cjs', 'real staged base engine and wheel cache'],
  ['mediawell-workspace-live.test.cjs', 'real staged base engine'],
  ['mediawell-bundled-native.test.cjs', 'staged native runtime and ad-hoc signing'],
  ['mediawell-native-identity.test.cjs', 'staged native runtime and ad-hoc signing'],
  ['package-integrity.test.cjs', 'staged native media tools and ad-hoc signing'],
]);

const files = readdirSync(path.join(root, directory))
  .filter(file => file.endsWith('.test.cjs')).sort();
for (const file of exclusions.keys()) {
  if (!files.includes(file)) throw new Error(`Stale desktop CI exclusion: ${file}`);
}
const selected = files.filter(file => !exclusions.has(file));
if (!selected.length) throw new Error('No desktop unit test files selected.');

console.log(`Desktop CI selected ${selected.length} of ${files.length} files from the npm test glob.`);
for (const file of files) {
  const reason = exclusions.get(file);
  console.log(reason ? `exclude ${file} — ${reason}` : `run ${file}`);
}
console.log('Files with both unit and staged cases retain their existing prerequisite skips.');

if (!process.argv.includes('--list')) {
  const result = spawnSync(process.execPath, [
    '--test', '--test-concurrency=2', '--test-reporter=spec',
    ...selected.map(file => path.join(directory, file)),
  ], { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.signal) console.error(`Desktop test process terminated by ${result.signal}.`);
  process.exitCode = result.status ?? 1;
}
