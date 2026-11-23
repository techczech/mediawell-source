import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DomUtils, parseDocument } from 'htmlparser2';

const root = fileURLToPath(new URL('../../', import.meta.url));
const web = join(root, 'web');
const drivers = new Map([
  ['src/document-screens.test.html', 'desktop/tests/document-screen.browser.cjs'],
]);

function headlessShell() {
  const override = process.env.CHROME_HEADLESS_SHELL;
  if (override) {
    const executable = realpathSync(override);
    if (basename(executable) !== 'chrome-headless-shell') {
      throw new Error('CHROME_HEADLESS_SHELL must point to chrome-headless-shell.');
    }
    accessSync(executable, constants.X_OK);
    return executable;
  }

  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH || join(
    process.platform === 'darwin' ? join(homedir(), 'Library/Caches') : process.env.XDG_CACHE_HOME || join(homedir(), '.cache'),
    'ms-playwright',
  );
  const builds = existsSync(cache) ? readdirSync(cache).filter(name => /^chromium_headless_shell-\d+$/.test(name)) : [];
  builds.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  const platform = process.platform === 'darwin' ? `mac-${process.arch === 'arm64' ? 'arm64' : 'x64'}`
    : process.arch === 'arm64' ? 'linux-arm64' : 'linux64';
  for (const build of builds) {
    const executable = join(cache, build, `chrome-headless-shell-${platform}`, 'chrome-headless-shell');
    if (existsSync(executable) && basename(realpathSync(executable)) === 'chrome-headless-shell') return executable;
  }
  throw new Error('No Playwright chrome-headless-shell found. Set CHROME_HEADLESS_SHELL to its executable.');
}

let stopChild;
let interruption;
const interrupt = signal => {
  interruption = signal;
  stopChild?.(`interrupted by ${signal}`);
};
process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);

function run(command, args, { timeout, ...options }) {
  if (interruption) throw new Error(`interrupted by ${interruption}`);
  return new Promise((resolve, reject) => {
    // The Document driver launches its own Chromium. Stop the entire test group on a timeout.
    const child = spawn(command, args, { ...options, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', failure;
    stopChild = message => {
      failure ??= new Error(message);
      if (!child.pid) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    };
    const timer = setTimeout(() => stopChild(`timed out after ${timeout / 1000}s`), timeout);
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', error => { failure ??= error; });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      stopChild = undefined;
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error(stderr.trim() || stdout.trim() || `exited with ${signal ?? code}`));
      else resolve(stdout);
    });
  });
}

const resultNode = html => DomUtils.getElementById('result', parseDocument(html).children);

async function checkFixture(fixture, index, { chrome, dist, scratch, env }) {
  const driver = drivers.get(fixture);
  if (driver) {
    await run(process.execPath, [join(root, driver)], { cwd: root, env, timeout: 180_000 });
    return 'PASS';
  }

  const page = pathToFileURL(join(dist, fixture));
  page.hash = 'check';
  if (fixture === 'src/vault-screens.test.html') {
    const runner = join(root, 'desktop/tests/document-screen.browser.cjs');
    return (await run(process.execPath, [runner, '--check-vault', page.href, join(scratch, `profile-${index}`)], {
      cwd: root, env, timeout: 140_000,
    })).trim();
  }
  const html = await run(chrome, [
    `--user-data-dir=${join(scratch, `profile-${index}`)}`,
    '--allow-file-access-from-files',
    // Process checks the work-line layout and advances several polling intervals.
    '--window-size=1440,900',
    '--virtual-time-budget=120000',
    '--dump-dom',
    page.href,
  ], { env, timeout: 45_000 });
  const result = resultNode(html);
  if (!result) throw new Error('missing #result and no browser driver is registered');
  const report = DomUtils.textContent(result).trim();
  if (!report) throw new Error('#result stayed empty after the browser time budget');
  return report;
}

async function main() {
  const chrome = headlessShell();
  const buildDir = join(root, '.build');
  mkdirSync(buildDir, { recursive: true });
  const scratch = mkdtempSync(join(buildDir, 'renderer-'));
  const dist = join(scratch, 'dist');
  const env = { ...process.env, CHROME_HEADLESS_SHELL: chrome, TMPDIR: scratch, TMP: scratch, TEMP: scratch };
  try {
    await run(process.execPath, [join(web, 'node_modules/vite/bin/vite.js'), 'build', '--config', 'vite.fixture.config.ts'], {
      cwd: web, env: { ...env, MW_FIXTURE_OUT: dist }, timeout: 90_000,
    });
    const fixtures = readdirSync(dist, { recursive: true }).filter(file => file.endsWith('.test.html')).sort();
    if (!fixtures.length) throw new Error('The Vite fixture bundle contains no *.test.html pages.');
    for (const [index, fixture] of fixtures.entries()) {
      try {
        const report = await checkFixture(fixture, index, { chrome, dist, scratch, env });
        if (!/^PASS(?: \d+)?$/.test(report)) throw new Error(report);
        console.log(`${fixture} ${report}`);
      } catch (error) {
        const detail = error.message.replace(/^FAIL\b\s*/, '').trim().replace(/\r?\n\s*/g, ' | ');
        console.error(`${fixture} FAIL${detail ? ` | ${detail}` : ''}`);
        process.exitCode = 1;
      }
      if (interruption) break;
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(`Renderer checks failed: ${error.message}`);
  process.exitCode = 1;
});
