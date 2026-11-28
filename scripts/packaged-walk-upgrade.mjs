#!/usr/bin/env node
// Upgrade leg of the hidden packaged walk. The release harness supplies native.cjs.
import { execFileSync, spawnSync } from 'node:child_process';
import { accessSync, constants, globSync, lstatSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const onDisk = [
  'desktop/release/mac*/MultiWell.app',
  '.build/alpha*/{package,merged-package}/mac*/MultiWell.app',
];
const versionParts = text => text.match(/^(\d+)\.(\d+)\.(\d+)-alpha\.(\d+)$/)?.slice(1).map(Number);
const compare = (a, b) => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
};
const beneath = (parent, child) => {
  const rel = relative(parent, child);
  return !!rel && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
};
const fields = file => {
  const read = key => execFileSync('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, file], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  return { name: read('CFBundleExecutable'), version: read('CFBundleShortVersionString') };
};

function bundleAt(path, owner) {
  if (!owner || !beneath(owner, path) || basename(path) !== 'MultiWell.app') throw new Error('Use a packaged release artefact in a registered MultiWell worktree.');
  const directory = realpathSync(path);
  if (directory !== path) throw new Error('Use a canonical bundle path with no symlink components.');
  const resources = join(directory, 'Contents/Resources');
  accessSync(join(resources, 'app.asar'), constants.R_OK);
  const python = join(resources, 'runtime/python/bin/python3');
  accessSync(python, constants.X_OK);
  const { name, version } = fields(join(directory, 'Contents/Info.plist'));
  if (name !== 'MultiWell' || !versionParts(version)) throw new Error(`Not a MultiWell alpha bundle: ${directory}`);
  accessSync(join(directory, 'Contents/MacOS', name), constants.X_OK);
  return { directory, resources, version, python };
}

function releaseWorktrees() {
  const worktrees = execFileSync('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: root, encoding: 'utf8' })
    .split('\0').filter(field => field.startsWith('worktree ')).map(field => field.slice(9));
  // The first worktree is the main checkout; release walks use isolated build artefacts.
  return worktrees.slice(1);
}

function previousBuild(worktrees, target) {
  const candidates = [];
  for (const worktree of worktrees) {
    for (const pattern of onDisk) {
      for (const match of globSync(pattern, { cwd: worktree })) {
        try {
          const candidate = bundleAt(join(worktree, match), worktree);
          if (compare(versionParts(candidate.version), target) < 0) candidates.push(candidate);
        } catch {
          // Worktrees can be pruned, and an interrupted package is not an available build.
        }
      }
    }
  }
  return candidates.sort((a, b) => compare(versionParts(b.version), versionParts(a.version)) ||
    a.directory.localeCompare(b.directory))[0];
}

function command(phase, executable, args, options) {
  const child = spawnSync(executable, args, { ...options, stdio: 'inherit' });
  const code = child.status ?? 1;
  console.log(`${phase} RESULT_EXIT=${code}`);
  if (code) throw child.error ?? new Error(`${phase} failed${child.signal ? ` (${child.signal})` : ''}.`);
}

function upgrade(previous, current, harness, work) {
  const mode = lstatSync(work);
  if (!mode.isDirectory() || mode.uid !== process.getuid() || (mode.mode & 0o077) ||
      realpathSync(work) !== work || readdirSync(work).length ||
      Buffer.byteLength(join(work, 'support/cli/socket')) > 103) {
    throw new Error('Supply an empty, private, canonical scratch directory with a short path.');
  }
  const driver = join(harness, 'native.cjs');
  const seed = join(import.meta.dirname, 'packaged-walk-seed.py');
  accessSync(driver, constants.R_OK);
  accessSync(seed, constants.R_OK);
  const recording = join(root, 'desktop/teaching-example/synthetic-harbour-briefing.m4a');
  writeFileSync(join(work, 'upgrade-builds.json'), JSON.stringify({ from: previous.version, to: current.version, recording }),
    { flag: 'wx', mode: 0o600 });
  const walk = (phase, bundle) => command(phase, process.execPath, [driver, phase, 'u00'], {
    cwd: root, env: { ...process.env, MW_ALPHA16_BUNDLE: bundle.directory, MW_ALPHA16_WORK: work },
  });
  walk('old-create', previous);
  command('old-seed', previous.python, ['-B', seed, work, previous.resources], {
    cwd: root, env: { PATH: '/usr/bin:/bin', HOME: join(work, 'home'), TMPDIR: join(work, 'tmp') },
  });
  walk('upgrade', current);
  walk('retry-probe', current);
}

let status = 1;
try {
  const [first, second, third] = process.argv.slice(2);
  const worktrees = releaseWorktrees();
  const select = first === '--select-before';
  if ((select && (process.argv.length !== 4 || !versionParts(second ?? ''))) ||
      (!select && (process.argv.length !== 5 || ![first, second, third].every(isAbsolute)))) {
    throw new Error('Usage: packaged-walk-upgrade.mjs <current app bundle> <release harness directory> <empty scratch directory>\n' +
      '       packaged-walk-upgrade.mjs --select-before <alpha version>');
  }
  const current = select ? { version: second } : bundleAt(first, worktrees.find(tree => beneath(tree, first)));
  const previous = previousBuild(worktrees, versionParts(current.version));
  if (!previous) {
    console.log(`upgrade SKIPPED: no earlier packaged MultiWell build found for ${current.version}`);
  } else {
    console.log(`upgrade source: ${previous.version} at ${previous.directory} → ${current.version}`);
    if (!select) upgrade(previous, current, second, third);
    status = 0;
  }
} catch (error) {
  console.error(`upgrade FAILED: ${error.message}`);
}
console.log(`WALK_STATUS=${status}`);
process.exitCode = status;
