'use strict';
// Trusted main-process measurements for the runtime planner: this Mac's platform, memory
// and pressure, and the MediaWell-owned destination's identity, writability and free
// space. Each value is measured now or reported as null; nothing is assumed from a model
// catalogue or a universal threshold. Backend capability is derived from the platform
// (Apple Silicon on macOS 14 or later for MLX; any arm64 Mac for CPU) and is confirmed
// only by the staged environment's own import check, never by this module.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { identity } = require('./mediawell-runtime-planner.cjs');

function bounded(file, args) {
  return new Promise(resolve => {
    execFile(file, args, { timeout: 3000, maxBuffer: 4096, env: { PATH: '/usr/bin:/bin', LANG: 'C' } }, (error, stdout) => resolve(error ? null : String(stdout).trim()));
  });
}

const PRESSURE = { 1: 'normal', 2: 'warning', 4: 'critical' };

async function measureComputer({ python, libraryAvailable, platform = process.platform, arch = process.arch, run = bounded }) {
  const osVersion = platform === 'darwin' ? await run('/usr/bin/sw_vers', ['-productVersion']) : null;
  const level = platform === 'darwin' ? await run('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level']) : null;
  const pythonAbi = /^3\.(\d+)\./.test(python?.version || '') ? 'cp3' + python.version.split('.')[1] : null;
  const major = Number(String(osVersion || '').split('.')[0]);
  const backends = platform === 'darwin' && arch === 'arm64' ? ['cpu', ...(major >= 14 ? ['mlx'] : [])] : [];
  return {
    os: platform, architecture: arch, osVersion: osVersion && /^\d+(\.\d+){1,2}$/.test(osVersion) ? osVersion : null, pythonAbi, backends,
    backendEvidence: 'platform-derived; confirmed only by the prepared environment import check',
    memoryBytes: os.totalmem(), memoryPressure: PRESSURE[Number(level)] ?? null, libraryAvailable: libraryAvailable === true,
  };
}

// The destination is MediaWell's own environments folder. Its identity binds the real
// path, device and inode, so a moved or replaced folder or another volume changes it.
async function measureDestination(folder, { retainedActiveBytes = null } = {}) {
  const snapshot = { destinationRootId: null, writable: false, freeBytes: null, blockSize: null, retainedActiveBytes, scratchBytes: null, allocationOverheadBytes: null };
  try {
    await fs.mkdir(folder, { recursive: true, mode: 0o700 });
    const real = await fs.realpath(folder);
    const stat = await fs.lstat(real, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || Number(stat.uid) !== process.getuid() || Number(stat.mode) & 0o022) return snapshot;
    snapshot.destinationRootId = identity({ path: real, device: stat.dev.toString(), inode: stat.ino.toString() });
    const probe = path.join(real, `.write-probe.${randomBytes(8).toString('hex')}.tmp`);
    const handle = await fs.open(probe, 'wx', 0o600);
    try { await handle.writeFile('probe'); await handle.sync(); snapshot.writable = true; }
    finally { await handle.close(); await fs.rm(probe, { force: true }); }
    const space = await fs.statfs(real);
    snapshot.freeBytes = Number(space.bavail) * Number(space.bsize);
    snapshot.blockSize = Number(space.bsize);
  } catch { snapshot.writable = false; }
  return snapshot;
}

module.exports = { measureComputer, measureDestination };
