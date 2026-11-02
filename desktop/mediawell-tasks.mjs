// Tasks in a vault (main process only). The engine holds the store and the runner
// (rag_worker/task_runner.py); this is the way to it. The window names a vault and the verb's
// values. Main adds where the vault is, from the store it alone holds, on every call, so no path
// crosses the bridge and a task can reach nothing but that vault's own folders and record.
//
// Schedules need a clock outside any request, so main ticks: for each open vault, the engine
// decides what is due and starts at most one job. Idle time is only known here.
import { BrowseRefused, engineJson } from './mediawell-browse.mjs';

export const TICK_MS = 120_000;
const AWAY = 'This vault is not open, or its record folder is not connected.';
const VERBS = {
  list: [], get: ['taskId'], create: ['spec'], edit: ['taskId', 'changes'], run: ['taskId'], sample: ['taskId', 'candidates'],
  status: ['runId'], pause: ['runId'], stop: ['runId'], failures: ['runId', 'offset'], sampleResults: ['runId'], coverage: [], reask: ['taskId', 'path'],
  timeRange: ['taskId', 'scope', 'model'],
};

export function createTaskAuthority({ runtime, vaults, idleSeconds = () => 0, every = TICK_MS }) {
  let timer = null, ticking = false;

  async function call(id, verb, args) {
    const place = await vaults.workPlace(id);
    if (!place) throw new BrowseRefused(AWAY);
    return engineJson(await runtime.browseControl('task', { vaultId: id, verb, args, ...place }));
  }

  // Failures here are not anyone's to read: the next tick looks again, and a run says its own state.
  async function tick() {
    if (ticking || runtime.state?.status !== 'ready') return;
    ticking = true;
    try {
      for (const id of vaults.opened()) {
        const result = await call(id, 'tick', { idleSeconds: idleSeconds() }).catch(() => null);
        if (result?.started) break;
      }
    } finally { ticking = false; }
  }

  const verbs = Object.fromEntries(Object.entries(VERBS).map(([verb, names]) => [verb, (id, ...values) => {
    const args = {};
    names.forEach((name, index) => { if (values[index] !== undefined) args[name] = values[index]; });
    return call(id, verb, args);
  }]));

  return {
    ...verbs,
    tick,
    start() { if (!timer) { timer = setInterval(() => { void tick(); }, every); timer.unref?.(); } },
    stop() { clearInterval(timer); timer = null; },
  };
}

// The window's verbs. Each carries a vault id first; every call is validated as coming from the
// trusted main frame. The tick is not one of them, and these are not in BROWSE_ACTIONS, so the
// headless content broker does not reach them.
export function installTaskIpc({ ipcMain, validateMain, authority }) {
  return Object.entries(VERBS).map(([verb, names]) => {
    const channel = `mediawell:task-${verb}`;
    ipcMain.handle(channel, (event, ...args) => {
      validateMain(event);
      if (args.length < 1 || args.length > names.length + 1) throw new TypeError('Invalid task request.');
      return authority[verb](...args);
    });
    return channel;
  });
}
