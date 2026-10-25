'use strict';
// Whether anything still holds the archive engine's leases on one data root. The engine
// holds the controller lease (desktop-controller.lock) and passes it to its job supervisor,
// which runs in a session of its own, outside the engine's process group, and keeps the
// lease until its worker group has stopped, even after the engine is killed. The worker
// holds the ingestion lease (ingestion.lock) while it imports or processes. So once
// MediaWell's own engine group is proven gone, a held lease is a supervisor or worker that
// may still write that root: nothing may switch away from it, start on it or delete it.
//
// The probe is the engine's own read-only one (rag_worker/desktop_relocation.held), run by
// the bundled base interpreter: read-only descriptors, a non-blocking flock released at
// once, no lock file created. A lock file that does not exist was never opened, so nobody
// holds it. Any answer other than a clear "not held" counts as held.
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');

const LOCKS = ['desktop-controller.lock', 'ingestion.lock'];
// A supervisor that lost its engine stops its worker group within a 4-second grace (then
// SIGKILL until gone) before it releases the lease; this allows for that and a margin.
const LEASE_RELEASE_MS = 15_000;
const PROBE_MS = 10_000, POLL_MS = 250, MAX_OUTPUT = 4096;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// True unless the helper clearly answers that no listed lock is held. It is bounded in
// time and output, killed on either, and the answer waits for its exit.
function held({ python, engine }, locks, timeout = PROBE_MS) {
  return new Promise(resolve => {
    let child, output = '', timer;
    try {
      child = spawn(python, ['-I', '-B', '-c', 'import sys; sys.path.insert(0, sys.argv[1]); from rag_worker.desktop_relocation import main; main()', engine], {
        env: { PATH: '/usr/bin:/bin', LANG: 'en_GB.UTF-8', PYTHONDONTWRITEBYTECODE: '1' }, stdio: ['pipe', 'pipe', 'ignore'], shell: false,
      });
    } catch { resolve(true); return; }
    timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; if (output.length > MAX_OUTPUT) child.kill('SIGKILL'); });
    child.stdin.on('error', () => {});
    child.once('error', () => { clearTimeout(timer); resolve(true); });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      try { const answer = JSON.parse(output); resolve(!(code === 0 && !signal && answer.ok === true && answer.held === false)); }
      catch { resolve(true); }
    });
    child.stdin.end(JSON.stringify({ locks }));
  });
}

// The lease files present in a data root (an entry that cannot be inspected is probed).
async function present(data) {
  const found = [];
  for (const name of LOCKS) {
    const filename = path.join(data, name);
    if (await fs.lstat(filename).then(() => true, error => error.code !== 'ENOENT')) found.push(filename);
  }
  return found;
}

/**
 * Resolves true once no lease on `data` is held, checking until `waitMs` has passed;
 * false if one is still held (or cannot be proven free) then. `tools` locates the
 * bundled base interpreter and the engine source.
 */
async function leasesReleased(data, tools, { waitMs = LEASE_RELEASE_MS, pollMs = POLL_MS } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const locks = await present(data);
    if (!locks.length || !await held(tools, locks)) return true;
    if (Date.now() >= deadline) return false;
    await delay(pollMs);
  }
}

module.exports = { leasesReleased, LEASE_RELEASE_MS, LOCKS };
