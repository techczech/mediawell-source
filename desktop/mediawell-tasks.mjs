// Tasks in a vault (main process only). The engine holds the store and the runner
// (rag_worker/task_runner.py); this is the way to it. The window names a vault and the verb's
// values. Main adds where the vault is, from the store it alone holds, on every call, so no path
// crosses the bridge and a task can reach nothing but that vault's own folders and record.
//
// Schedules need a clock outside any request, so main ticks: for each open vault, the engine
// decides what is due and starts at most one job. Idle time is only known here.
//
// A run that sends anything off this Mac is confirmed here, by a native question main words from
// the engine's own numbers. The page can neither answer it nor see the nonce the engine binds to
// what was shown, the way it cannot answer Turn off Local only. So there is no verb that says yes.
import { BrowseRefused, engineJson } from './mediawell-browse.mjs';

export const TICK_MS = 120_000;
const PREPARE_POLL_MS = 1000;
const AWAY = 'This vault is not open, or its record folder is not connected.';
const NO_QUESTION = 'MultiWell could not ask you about this run, so nothing was sent.';
const ONE_QUESTION = 'Answer the question about the other run first.';
const KINDS = { text: 'text files', document: 'documents', image: 'pictures', pdf: 'PDFs', audio: 'audio', video: 'video' };
const ALL_KINDS = Object.keys(KINDS);
const VERBS = {
  list: [], get: ['taskId'], create: ['spec'], edit: ['taskId', 'changes'], run: ['taskId'], sample: ['taskId', 'candidates'],
  status: ['runId'], pause: ['runId'], stop: ['runId'], failures: ['runId', 'offset'], sampleResults: ['runId'], coverage: [], reask: ['taskId', 'path'],
  timeRange: ['taskId', 'scope', 'model'], models: ['kind'],
};

const joined = values => values.length > 1 ? `${values.slice(0, -1).join(', ')} and ${values.at(-1)}` : values[0];
const counted = (count, kinds) => `${count} ${count === 1 ? 'item' : kinds.length === 1 ? KINDS[kinds[0]] ?? 'items' : 'items'}`;

// The words of the question, from what the engine fixed. Each line is what one run will do.
export function sendQuestion({ taskName, items, leftOut, sends }) {
  const companies = [...new Set(sends.map(line => line.company))];
  const kinds = [...new Set(sends.flatMap(line => line.kinds))];
  const facts = sends.map(line => `${line.company}, ${line.model}: ${counted(line.items, line.kinds)}, the whole files`);
  const unsent = ALL_KINDS.filter(kind => !kinds.includes(kind)).map(kind => KINDS[kind]);
  return {
    type: 'warning', noLink: true, message: `Send ${counted(items, kinds)} to ${joined(companies)}?`,
    detail: [`Running ${taskName} sends the items below to ${companies.length === 1 ? 'a company' : 'companies'} outside this Mac. You are asked again before every run that uses an external model.`,
      `Kinds sent: ${joined(kinds.map(kind => KINDS[kind] ?? kind))}.`, `How many: ${items} ${items === 1 ? 'item' : 'items'}.`, `Which company: ${facts.join('; ')}, using your key.`,
      'Also sent: your instruction, with each item.', `Not sent: ${[...unsent, 'tags, notes and the record'].join(', ')}.`,
      ...leftOut.map(({ items: count, reason }) => `Left out, not sent: ${count} ${count === 1 ? 'item' : 'items'}. ${reason}`)].join('\n'),
    buttons: ['Cancel', 'Run'], defaultId: 0, cancelId: 0,
  };
}

export function createTaskAuthority({ runtime, vaults, dialog = null, window = null, idleSeconds = () => 0, every = TICK_MS, pollMs = PREPARE_POLL_MS }) {
  let timer = null, ticking = false, asking = false;
  const following = new Set();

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

  // The person's answer. The nonce stays in here.
  async function question(id, asked) {
    const answer = await (dialog ? Promise.resolve().then(() => dialog.showMessageBox(window, sendQuestion(asked))).catch(() => null) : null);
    if (answer?.response !== 1) {
      const view = await call(id, 'cancelSend', { runId: asked.runId });
      if (!dialog) throw new BrowseRefused(NO_QUESTION);
      return { ...view, cancelled: true };
    }
    return call(id, 'grantSend', { runId: asked.runId, nonce: asked.nonce });
  }

  // A worker is reading what would leave, which can take a while, so the window has its answer
  // already. The question comes up here when the worker knows. A run that ends says so itself.
  function follow(id, runId) {
    if (following.has(runId)) return;
    following.add(runId);
    const look = async () => {
      let going = true;
      if (!asking) {
        asking = true;
        try {
          const seen = await call(id, 'askStatus', { runId });
          going = seen?.preparing === true;
          if (seen?.asks === true) await question(id, seen);
        } catch { going = false; } finally { asking = false; }
      }
      if (going) setTimeout(look, pollMs).unref?.(); else following.delete(runId);
    };
    setTimeout(look, pollMs).unref?.();
  }

  // What the engine asks, then the person's answer, then the verb. Only one question at a time: a
  // page cannot stack them up.
  async function confirmed(id, ask, args, go) {
    if (asking) throw new BrowseRefused(ONE_QUESTION);
    asking = true;
    try {
      const asked = await call(id, ask, args);
      if (asked?.preparing === true) { follow(id, asked.runId); return { ...asked.view, preparing: true }; }
      if (asked?.asks !== true) return asked?.view ?? go();
      return await question(id, asked);
    } finally { asking = false; }
  }

  const verbs = Object.fromEntries(Object.entries(VERBS).map(([verb, names]) => [verb, (id, ...values) => {
    const args = {};
    names.forEach((name, index) => { if (values[index] !== undefined) args[name] = values[index]; });
    return call(id, verb, args);
  }]));

  return {
    ...verbs,
    run: (id, taskId) => confirmed(id, 'askRun', { taskId }, () => verbs.run(id, taskId)),
    sample: (id, taskId, candidates) => confirmed(id, 'askSample', candidates === undefined ? { taskId } : { taskId, candidates }, () => verbs.sample(id, taskId, candidates)),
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
