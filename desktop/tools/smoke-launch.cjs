'use strict';
// One bounded hidden launch of the app for smoke-archive-desktop.cjs. It always settles:
// on a timeout or an output flood the engines the app reported (ARCHIVE_SMOKE_PID) are
// killed first, while the app is still their parent, then the app gets SIGTERM and,
// after a grace, SIGKILL. Only processes that are provably the app's own engine groups
// are signalled: a reported pid must lead its own group and have the app as its parent.
// Output is parsed line by line and capped; nothing but the protocol lines is kept.
const { spawn, execFile } = require('node:child_process');

const MAX_OUTPUT = 8 * 1024 * 1024, MAX_STAGES = 2000;

// pid, parent and group of every process (no names or arguments); null when unreadable.
function processTable() {
  return new Promise(resolve => {
    execFile('/bin/ps', ['-A', '-o', 'pid=,ppid=,pgid='], { timeout: 5000, maxBuffer: 8 * 1024 * 1024, env: { PATH: '/usr/bin:/bin', LANG: 'C' } }, (error, stdout) => {
      if (error) { resolve(null); return; }
      resolve(stdout.split('\n').map(line => line.trim().split(/\s+/).map(Number)).filter(row => row.length === 3 && row.every(Number.isSafeInteger)));
    });
  });
}

// Kills each reported engine group that still belongs to the running app. Returns the
// pids it signalled.
async function killOwnedEngines(appPid, reported, table = processTable) {
  if (!reported.size) return [];
  const rows = await table();
  if (!rows) return [];
  const killed = [];
  for (const pid of reported) {
    if (!rows.some(([p, ppid, pgid]) => p === pid && pgid === pid && ppid === appPid)) continue;
    try { process.kill(-pid, 'SIGKILL'); killed.push(pid); } catch {}
  }
  return killed;
}

function launchBounded(executable, args, { env, cwd, timeout, killGrace = 15_000, closeGrace = 5000, maxOutput = MAX_OUTPUT, table = processTable }) {
  return new Promise(resolve => {
    const owned = new Set(), stages = [];
    let result = null, size = 0, pending = '', failure = null, settled = false, exit = null, killed = [];
    let child, timer, killer, closer;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer); clearTimeout(killer); clearTimeout(closer);
      resolve({ code: exit?.code ?? null, signal: exit?.signal ?? null, result, stages, failure, pid: child?.pid, owned: [...owned], killed });
    };
    const stop = async reason => {
      if (failure || settled) return;
      failure = reason;
      killed = await killOwnedEngines(child.pid, owned, table).catch(() => []);
      try { child.kill('SIGTERM'); } catch {}
      killer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, killGrace);
    };
    try { child = spawn(executable, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch { failure = 'launch'; finish(); return; }
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (failure) return;
      size += chunk.length;
      if (size > maxOutput) { void stop('output'); return; }
      const lines = (pending + chunk).split('\n');
      pending = lines.pop();
      if (pending.length > 64 * 1024) pending = '';
      for (const line of lines) {
        if (line.startsWith('ARCHIVE_SMOKE_RESULT ')) { try { result = JSON.parse(line.slice(21)); } catch { result = null; } }
        else if (line.startsWith('ARCHIVE_SMOKE_STAGE ')) { if (stages.length < MAX_STAGES) stages.push(line.slice(20)); }
        else if (line.startsWith('ARCHIVE_SMOKE_PID ')) { const pid = Number(line.slice(18)); if (Number.isSafeInteger(pid) && pid > 1) owned.add(pid); }
      }
    });
    // Never forward unredacted engine or Electron diagnostics.
    child.stderr.resume();
    child.once('error', () => { if (!failure) failure = 'launch'; finish(); });
    child.once('exit', (code, signal) => { exit = { code, signal }; closer = setTimeout(finish, closeGrace); });
    child.once('close', () => { if (exit) finish(); });
    timer = setTimeout(() => void stop('timeout'), timeout);
  });
}

module.exports = { launchBounded, killOwnedEngines, processTable };
