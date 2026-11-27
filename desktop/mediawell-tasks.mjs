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
import { readPageXml } from './mediawell-page-xml.mjs';

export const TICK_MS = 120_000;
const PREPARE_POLL_MS = 1000;
// The question about one page waits this long for the person (and its preparation this long to finish).
export const PAGE_ASK_MS = 120_000;
// How long main waits for the engine to record that the page question expired.
const EXPIRE_MS = 10_000;
const LATE = Symbol('late');
const ASK_TIMED_OUT = 'The question about sending this page timed out, so nothing was sent. Ask again to see it once more.';
const AWAY = 'This vault is not open, or its record folder is not connected.';
const NO_QUESTION = 'MultiWell could not ask you about this run, so nothing was sent.';
const NO_REBUILD_QUESTION = 'MultiWell could not ask you about this, so the search index was not changed.';
const ONE_QUESTION = 'Answer the question about the other run first.';
const NOTHING_TO_PAUSE = 'No job is holding the worker now, so nothing was paused.';
const NOT_A_VAULT_TASK = 'This job is not a task in a vault, so it cannot be paused here. Wait for it to finish.';
const UNNAMED_VAULT = 'another vault';
// What the window may know of the job holding the worker. Another vault's job is named by its task, its vault and
// its counts; its run is that vault's own, so it does not cross. Nothing here holds a path or an item name.
const BLOCKER_FIELDS = ['operation', 'model', 'vaultId', 'taskName', 'state', 'phase', 'completed', 'queued', 'updatedAt'];
const KINDS = { text: 'text files', document: 'documents', image: 'pictures', pdf: 'PDFs', audio: 'audio', video: 'video' };
const ALL_KINDS = Object.keys(KINDS);
const VERBS = {
  acceptSample: ['runId'],
  archiveItems: ['offset', 'tag', 'kinds'],
  reviewItems: ['taskId', 'offset'], decideProposal: ['taskId', 'path', 'proposalId', 'action', 'revision', 'text'],
  list: [], get: ['taskId'], create: ['spec'], edit: ['taskId', 'changes'], run: ['taskId', 'runId'], sample: ['taskId', 'candidates', 'sampleTarget'],
  status: ['runId'], pause: ['runId'], stop: ['runId', 'keepComparison'], failures: ['runId', 'offset', 'reason'], runItems: ['runId', 'offset'], runSummary: ['runId'], sampleResults: ['runId'], coverage: [], receipt: ['taskId'], receipts: [], reask: ['taskId', 'path'],
  failureReasons: ['runId'], retryItems: ['taskId', 'runId', 'paths'], outstandingFailures: ['taskId', 'offset', 'reason'], outstandingReasons: ['taskId'],
  timeRange: ['taskId', 'scope', 'model'], models: ['kind'], searchPlan: [], searchReadiness: [], searchCoverage: [], makeSearchable: [],
  itemRecord: ['path', 'page'], recordStates: ['paths'],
  organisations: [], saveOrganisation: ['entry', 'revision'], removeOrganisation: ['id', 'revision'], setCategories: ['path', 'tags', 'revision'],
  decidePageXml: ['path', 'proposalId', 'action', 'revision'],
};
const RECORD_READS = ['itemRecord', 'recordStates'];
// Saved organisation lives in the record folder (rag_worker/organisation_store.py), so these go where a record read
// goes: a gallery stays readable, and changeable, while one of the vault's folders is away.
export const RECORD_PLACE = [...RECORD_READS, 'organisations', 'saveOrganisation', 'removeOrganisation', 'setCategories', 'decidePageXml'];
// Replies tied to the captured grant are checked again after decoding.
export const STILL_HELD = ['archiveItems', 'reviewItems', 'searchReadiness', 'itemRecord', 'recordStates', 'runItems', 'runSummary', 'organisations',
  'failures', 'failureReasons', 'outstandingFailures', 'outstandingReasons', 'receipt', 'receipts', 'status',
  'run', 'sample', 'retryItems', 'sampleResults', 'acceptSample', 'importPageXml', 'decidePageXml'];
const MAX_RETRY = 512;
const MAX_PATH = 4096;

// A retry names one task, one of its runs or null for the task's outstanding failures, and 1 to 512 different failed
// items. The engine checks they are.
export function retryArgs(taskId, runId, paths, ...extra) {
  const text = (value, most) => typeof value === 'string' && value.length > 0 && value.length <= most;
  if (extra.length || !text(taskId, 200) || !(runId === null || text(runId, 200)) || !Array.isArray(paths) || paths.length < 1 || paths.length > MAX_RETRY
    || !paths.every(path => text(path, MAX_PATH)) || new Set(paths).size !== paths.length) throw new TypeError('Invalid task request.');
  return { taskId, runId, paths: [...paths] };
}
// Run's optional value is either a run to resume or a comparison sample to queue.
function runTarget(value) {
  if (value === undefined) return {};
  if (typeof value === 'string') return { runId: value };
  if (value && Object.keys(value).length === 1 && Object.hasOwn(value, 'sampleRunId')
      && typeof value.sampleRunId === 'string' && /^[0-9a-f]{32}$/.test(value.sampleRunId)) {
    return { sampleRunId: value.sampleRunId };
  }
  throw new TypeError('Invalid task request.');
}

const FIND_FIELDS = ['query', 'picture', 'kinds', 'limit', 'method'];


const joined = values => values.length > 1 ? `${values.slice(0, -1).join(', ')} and ${values.at(-1)}` : values[0];
const counted = (count, kinds) => `${count} ${count === 1 ? 'item' : kinds.length === 1 ? KINDS[kinds[0]] ?? 'items' : 'items'}`;
// A PDF goes as its page text and scanned pages and a video as sampled frames, never as the file.
const asSent = kinds => joined([
  ...(kinds.some(kind => kind !== 'pdf' && kind !== 'video') ? ['the whole files'] : []),
  ...(kinds.includes('pdf') ? ['PDFs as their text and pictures of scanned pages'] : []),
  ...(kinds.includes('video') ? ['video as frames sampled from it'] : []),
]);

// The words of the question, from what the engine fixed. Each line is what one run will do.
export function sendQuestion({ taskName, items, leftOut, sends, readText, retry, subject }) {
  if (readText) {
    const company = line => line.source === 'transkribus' ? 'Transkribus' : line.company;
    const destinations = [...new Set(sends.map(company))];
    const filename = Array.from(subject?.first?.name ?? '');
    const file = filename.length > 60 ? filename.slice(0, 30).join('') + '…' + filename.slice(-29).join('') : filename.join('');
    const page = subject?.first?.page;
    const name = items === 1 ? (file ? page == null ? file : `page ${page} of ${file}` : 'one page image') : `${items} pages`;
    const networks = {
      loopback: 'This address is on this Mac. MultiWell cannot see what the server does with the page, so it asks as it does for any other server.',
      private: 'This address is on your local or private network.',
      public: 'This address is on the public internet.',
    };
    const facts = sends.flatMap(line => {
      const one = line.items === 1;
      const recipient = line.source === 'transkribus' ? 'READ-COOP (Transkribus)' : `${line.company} (${line.destination})`;
      const model = line.modelName || line.model;
      const pictures = one ? 'One picture of this page leaves'
        : `Pictures of ${line.items} pages${subject?.files === 1 && file ? ` of ${file}` : subject?.files > 1 ? ` from ${subject.files} files` : ''} leave`;
      return [
        `${pictures} this Mac for ${recipient}, to be read by the model ${model}.`,
        ...(line.again ? [`This page was sent to ${company(line)} previously, for the sample. The run reads it afresh, so it is sent again.`] : []),
        ...(line.instruction ? [`The transcription instruction is sent with ${one ? 'it' : 'them'}.`] : []),
        ...(Object.hasOwn(line, 'upstreamProvider') ? [line.upstreamProvider
          ? `OpenRouter passes the page on to ${line.upstreamProvider}.`
          : 'OpenRouter passes the page on to a provider MultiWell cannot name.'] : []),
        ...(line.destination.startsWith('http://') ? [`The connection is not encrypted: others on the network could see the ${one ? 'page' : 'pages'}.`] : []),
        ...Object.entries(networks).filter(([kind]) => line.destinationClasses?.includes(kind)).map(([, sentence]) => sentence),
      ];
    });
    const paid = sends.some(line => line.source === 'transkribus');
    return {
      type: 'warning', noLink: true, message: `Send ${name} to ${joined(destinations)}?`,
      detail: [...facts,
        ...(paid ? ['Transkribus is a paid service. Each page sent uses credits from your READ-COOP account.'] : []),
        ...(retry ? ['The earlier send was not confirmed by the server. Sending again may read the page twice and, on a paid service, charge twice.'] : []),
        'Nothing else is sent: no file name, no notes, no other page. You are asked again before every send.',
        ...leftOut.map(({ items: n, reason, kept }) => kept
          ? n === 1 ? 'Not sent again: one page already read as a sample. Its sample reading goes to Review results.'
            : `Not sent again: ${n} pages already read as samples. Their sample readings go to Review results.`
          : `Left out: ${n === 1 ? 'one page' : `${n} pages`}. ${reason}`)].join('\n'),
      buttons: ['Cancel', retry ? 'Send again' : items === 1 ? 'Send one page' : `Send ${items} pages`], defaultId: 0, cancelId: 0,
    };
  }
  const companies = [...new Set(sends.map(line => line.company))];
  const kinds = [...new Set(sends.flatMap(line => line.kinds))];
  const facts = sends.map(line => `${line.company}, ${line.model}: ${counted(line.items, line.kinds)}, ${asSent(line.kinds)}`);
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

const duration = seconds => seconds < 90 ? 'about a minute' : seconds < 5400 ? `about ${Math.round(seconds / 60)} minutes` : `about ${Math.round(seconds / 3600)} hours`;

// The words of the question, from what the engine fixed. A healthy index says so.
export function rebuildQuestion({ vaultName, needed, items, vectors, time, cost }) {
  const again = time?.measured ? `from ${duration(time.low_seconds)} to ${duration(time.high_seconds)} on this Mac` : 'as long as the first run; it has not been measured here yet';
  return {
    type: 'warning', noLink: true, message: `Rebuild the search index of ${vaultName}?`,
    detail: [needed ? 'This index was made by a different model, so it cannot be searched until it is rebuilt.' : 'This index is healthy and does not need rebuilding.',
      `What goes: ${vectors} search ${vectors === 1 ? 'vector' : 'vectors'} for ${items} ${items === 1 ? 'item' : 'items'}.`, cost, `Making them again takes ${again}.`, 'No other vault changes.'].join('\n'),
    buttons: ['Keep the index', 'Rebuild'], defaultId: 0, cancelId: 0,
  };
}

// The value, or LATE when `ms` passes first. A late value, or a late failure, is dropped.
function within(promise, ms) {
  let timer;
  promise.catch(() => {});
  const late = new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, ms), LATE); timer.unref?.(); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

export function createTaskAuthority({ runtime, vaults, dialog = null, window = null, idleSeconds = () => 0, every = TICK_MS, pollMs = PREPARE_POLL_MS, pageAskMs = PAGE_ASK_MS, leased = work => work() }) {
  let timer = null, ticking = null, asking = false;
  let nameSearch = null;
  const following = new Set();
  // Vaults with a rebuild question open. Nothing is scheduled there until it is answered.
  const rebuilding = new Set();

  // The reply and the grant it was asked under. `before` is the last check before the engine is asked: nothing is
  // awaited between it and the request.
  async function send(id, verb, args, before = null) {
    // A record read goes where the vault's records are, with the ids of all its stored folders: the record of an
    // original whose folder is away stays readable. Every other verb needs the folders that are here.
    const place = await (RECORD_PLACE.includes(verb) ? vaults.recordPlace(id, RECORD_READS.includes(verb)) : vaults.workPlace(id));
    if (!place) throw new BrowseRefused(AWAY);
    before?.();
    const epoch = place.epoch;
    const result = await engineJson(await runtime.browseControl('task', { vaultId: id, verb, args, ...place }));
    // Read results must still belong to this grant after the reply is decoded.
    if (STILL_HELD.includes(verb) && !vaults.stillHeld(id, epoch)) throw new BrowseRefused(AWAY);
    return { result, epoch };
  }
  const call = async (id, verb, args) => (await send(id, verb, args)).result;
  const stillAsking = (id, epoch) => { if (!vaults.stillHeld(id, epoch)) throw new BrowseRefused(AWAY); };

  const nameOf = id => Promise.resolve().then(() => vaults.vaultName(id)).then(name => typeof name === 'string' && name ? name : UNNAMED_VAULT, () => UNNAMED_VAULT);

  // The blocker as the window sees it: the allowed fields, and the vault's name from main's own store. The asking
  // vault's grant is checked again after the name lookup, as the last step before the reply reaches the window.
  async function described(id, verb) {
    const { result, epoch } = await send(id, verb, {});
    const blocker = result?.blocker;
    let shown = blocker;
    if (blocker && typeof blocker === 'object') {
      shown = Object.fromEntries(BLOCKER_FIELDS.filter(name => blocker[name] !== undefined).map(name => [name, blocker[name]]));
      if (blocker.vaultId === id && blocker.runId) shown.runId = blocker.runId;
      if (blocker.vaultId) shown.vaultName = await nameOf(blocker.vaultId);
    }
    stillAsking(id, epoch);
    return blocker === undefined ? result : { ...result, blocker: shown };
  }

  // Pause the job that holds the worker. The window names only its own vault: main reads the blocker itself, and
  // pauses through that vault's own pause, which the engine checks against the job it holds. A vault that is not
  // open has no grant here, so its work is not touched.
  async function pauseBlocking(id, ...extra) {
    if (extra.length) throw new TypeError('Invalid task request.');
    const { result, epoch } = await send(id, 'searchReadiness', {});
    const { blocker } = result ?? {};
    if (!blocker) throw new BrowseRefused(NOTHING_TO_PAUSE);
    if (blocker.operation !== 'task' || typeof blocker.vaultId !== 'string' || typeof blocker.runId !== 'string') throw new BrowseRefused(NOT_A_VAULT_TASK);
    const vaultName = await nameOf(blocker.vaultId);
    if (!await Promise.resolve().then(() => vaults.workPlace(blocker.vaultId)).catch(() => null)) throw new BrowseRefused(`Open ${vaultName} to pause its work.`);
    // The asking vault must still be open when the pause goes: its window asked, under its grant.
    const { result: view } = await send(blocker.vaultId, 'pause', { runId: blocker.runId }, () => stillAsking(id, epoch));
    return { paused: true, vaultName, state: typeof view?.state === 'string' ? view.state : null };
  }

  // The task a package preparation is bound to (mediawell-runtime-setup.mjs vaultTaskBinding), read here under this
  // vault's grant like every task call, and checked to be still held after the reply. Only what the binding uses
  // leaves; `held` says whether the grant it was read under still stands. Not a window verb: main calls it.
  async function preparationTask(id, taskId, ...extra) {
    if (extra.length || typeof taskId !== 'string') throw new TypeError('Invalid task request.');
    const { result, epoch } = await send(id, 'get', { taskId });
    stillAsking(id, epoch);
    const model = result?.model && typeof result.model === 'object' ? { source: result.model.source, id: result.model.id } : null;
    return { task: { id: result?.id, version: result?.version, label: result?.label, model }, held: () => vaults.stillHeld(id, epoch) };
  }

  // Failures here are not anyone's to read: the next tick looks again, and a run says its own state.
  async function tick() {
    if (ticking || runtime.state?.status !== 'ready') return;
    ticking = (async () => {
      for (const id of vaults.opened()) {
        if (rebuilding.has(id)) continue;
        const result = await call(id, 'tick', { idleSeconds: idleSeconds() }).catch(() => null);
        if (result?.started) break;
      }
    })().finally(() => { ticking = null; });
    await ticking;
  }

  // The engine records that the page question ran out of time: no yes can answer it and nothing starts.
  async function expired(id, runId) {
    const reply = await within(send(id, 'expireSend', { runId }), EXPIRE_MS).catch(() => LATE);
    if (reply === LATE) throw new BrowseRefused(ASK_TIMED_OUT);
    const { result, epoch } = reply;
    return { result: { ...(result?.view ?? { runId }), cancelled: true, timedOut: true }, epoch };
  }

  // The person's answer. The nonce stays in here. A page question (`limit` set) is closed when its time is up,
  // and an answer that comes after that is not looked at.
  async function question(id, asked, limit = null) {
    const closer = limit === null ? null : new AbortController();
    const shown = dialog ? Promise.resolve().then(() => dialog.showMessageBox(window, { ...sendQuestion(asked), ...(closer ? { signal: closer.signal } : {}) })).catch(() => null) : null;
    const answer = await (closer && dialog ? within(shown, limit) : shown);
    if (answer === LATE) {
      closer.abort();
      return expired(id, asked.runId);
    }
    if (answer?.response !== 1) {
      const { result, epoch } = await send(id, 'cancelSend', { runId: asked.runId });
      if (!dialog) throw new BrowseRefused(NO_QUESTION);
      return { result: { ...result, cancelled: true }, epoch };
    }
    return send(id, 'grantSend', { runId: asked.runId, nonce: asked.nonce });
  }

  // A look at a preparation about one page that has to end by `end`. A look that fails or does not come back in
  // time is LATE, like the deadline itself; only a vault that is no longer open is passed on as it is.
  const look = (id, runId, end) => Date.now() >= end ? Promise.resolve(LATE)
    : within(call(id, 'askStatus', { runId }), end - Date.now()).catch(error => {
      if (error?.message === AWAY) throw error;
      return LATE;
    });

  // A worker is reading what would leave, which can take a while, so the window has its answer
  // already. The question comes up here when the worker knows. A run that ends says so itself.
  // A question about one page keeps its two-minute limits here too.
  function follow(id, runId) {
    if (following.has(runId)) return;
    following.add(runId);
    const end = Date.now() + pageAskMs;
    let page = false;
    const glance = async () => {
      let going = true;
      if (!asking) {
        asking = true;
        try {
          const seen = page ? await look(id, runId, end) : await call(id, 'askStatus', { runId });
          if (seen === LATE) { going = false; await expired(id, runId).catch(() => null); return; }
          page ||= seen?.pageOnly === true;
          going = seen?.preparing === true;
          if (page && Date.now() >= end && (going || seen?.asks === true)) { going = false; await expired(id, runId).catch(() => null); return; }
          if (seen?.asks === true) await question(id, seen, page ? pageAskMs : null);
        } catch { going = false; } finally {
          asking = false;
          if (!going) following.delete(runId);
        }
      }
      if (going) setTimeout(glance, pollMs).unref?.(); else following.delete(runId);
    };
    setTimeout(glance, pollMs).unref?.();
  }

  // What the engine asks, then the person's answer, then the verb. Only one question at a time: a
  // page cannot stack them up.
  async function confirmed(id, ask, args, go) {
    if (asking) throw new BrowseRefused(ONE_QUESTION);
    asking = true;
    try {
      // The ask and the native answer can return a run view without calling the plain verb.
      let { result: asked, epoch } = await send(id, ask, args);
      stillAsking(id, epoch);
      // The comparison screen needs the native answer for the side it just started.
      const comparison = ask === 'askSample' && (args.sampleTarget?.compare === true ||
        typeof args.sampleTarget?.compareRunId === 'string');
      // A question about one page holds the latch, so it has a deadline: for its preparation, then for the answer.
      // The engine says which questions are about one page, so a page run resumed by its id is timed too.
      const pageOnly = args.sampleRunId !== undefined || comparison || asked?.pageOnly === true;
      if (asked?.preparing === true && pageOnly) {
        const { runId } = asked;
        const end = Date.now() + pageAskMs;
        do {
          await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, Math.max(0, end - Date.now()))));
          stillAsking(id, epoch);
          const seen = await look(id, runId, end);
          stillAsking(id, epoch);
          if (seen === LATE) return (await expired(id, runId)).result;
          asked = seen;
        } while (asked?.preparing === true);
        // The time is checked again once the reply is in hand: no dialog opens after it has run out.
        if (Date.now() >= end && asked?.asks === true) return (await expired(id, runId)).result;
        if (asked?.ended && asked.expired) return { ...asked.view, cancelled: true, timedOut: true };
        if (asked?.ended && !comparison) throw new BrowseRefused(asked.view?.reason || 'The page run could not be prepared.');
      }
      if (asked?.preparing === true) { follow(id, asked.runId); return { ...asked.view, preparing: true }; }
      if (asked?.asks !== true) return asked?.expired ? { ...asked.view, cancelled: true, timedOut: true } : asked?.view ?? go();
      const { result, epoch: answerEpoch } = await question(id, asked, pageOnly || asked.pageOnly === true ? pageAskMs : null);
      stillAsking(id, answerEpoch);
      return result;
    } finally { asking = false; }
  }

  const verbs = Object.fromEntries(Object.entries(VERBS).map(([verb, names]) => [verb, (id, ...values) => {
    const args = {};
    names.forEach((name, index) => { if (values[index] !== undefined) args[name] = values[index]; });
    return call(id, verb, args);
  }]));

  async function importPageXml(id, path) {
    if (typeof path !== 'string' || !path.length || path.length > MAX_PATH) throw new TypeError('Invalid task request.');
    if (!dialog?.showOpenDialog) throw new BrowseRefused('The PAGE XML file picker is unavailable.');
    if (asking) throw new BrowseRefused(ONE_QUESTION);
    asking = true;
    try {
      const place = await vaults.workPlace(id);
      if (!place) throw new BrowseRefused(AWAY);
      const { epoch } = place;
      const choice = await dialog.showOpenDialog(window, {
        title: 'Import PAGE XML for this picture', properties: ['openFile'],
        filters: [{ name: 'PAGE XML', extensions: ['xml'] }],
      });
      if (choice.canceled) return { cancelled: true };
      stillAsking(id, epoch);
      if (choice.filePaths?.length !== 1) throw new BrowseRefused('Choose one local PAGE XML file.');
      const xml = await readPageXml(choice.filePaths[0]);
      return (await send(id, 'importPageXml', { path, xml }, () => stillAsking(id, epoch))).result;
    } finally {
      asking = false;
    }
  }

  // Destroying vectors is the person's own answer, in main's window. The window can only start this:
  // the verb and its nonce do not reach it, and the yes holds for this vault's index as it was shown.
  async function rebuildIndex(id) {
    if (asking) throw new BrowseRefused(ONE_QUESTION);
    if (!dialog) throw new BrowseRefused(NO_REBUILD_QUESTION);
    asking = true;
    rebuilding.add(id);
    try {
      await ticking;      // a tick already under way has its say first, so the question sees what it started
      const { nonce, ...asked } = await call(id, 'askRebuild', {});
      const answer = await Promise.resolve().then(async () => dialog.showMessageBox(window, rebuildQuestion({ ...asked, vaultName: await vaults.vaultName(id) }))).catch(() => null);
      if (answer?.response !== 1) return { cancelled: true };
      return await call(id, 'rebuildIndex', { nonce });
    } finally { asking = false; rebuilding.delete(id); }
  }

  // One query across chosen vaults. Main names what is reachable now and looks again at the end, so a
  // vault released while the engine was answering gives nothing. Only the page of results is looked at.
  async function find(ids, request) {
    if (!Array.isArray(ids) || !ids.length || request === null || typeof request !== 'object') throw new TypeError('Invalid search request.');
    const asked = Object.fromEntries(FIND_FIELDS.filter(name => request[name] !== undefined).map(name => [name, request[name]]));
    // A search of any method supersedes the file-name walk in this window.
    nameSearch?.controller.abort();
    const search = asked.method === 'names' ? { id: request.searchId, controller: new AbortController() } : null;
    nameSearch = search;
    const signal = search?.controller.signal;
    const empty = { hits: [], vaults: [] };
    try {
      const names = asked.method === 'names';
      const unavailable = id => ({ vault_id: id, searched: false,
        message: names ? 'This vault is not open, or its folders or record folder are not connected.' : AWAY });
      // recordPlace supplies the same checked roots as workPlace, plus the count of folders that are away.
      const looked = await Promise.all([...new Set(ids)].map(async id => [id,
        await (names ? vaults.recordPlace(id) : vaults.workPlace(id)).catch(() => null)]));
      signal?.throwIfAborted();
      const placed = new Map(looked.filter(([, place]) => place?.folders?.length));
      const away = looked.filter(([id]) => !placed.has(id)).map(([id]) => unavailable(id));
      if (!placed.size) return { hits: [], vaults: away };
      const target = [...placed].map(([vaultId, { members, ...place }]) => ({ vaultId, ...place }));
      const found = await engineJson(await runtime.browseControl('find', { ...asked, vaults: target }, { signal }));
      signal?.throwIfAborted();
      const held = id => placed.has(id) && vaults.stillHeld(id, placed.get(id).epoch);
      const coverage = found.vaults.map(line => {
        if (!held(line.vault_id)) return unavailable(line.vault_id);
        if (!names || !line.names) return line;
        const place = placed.get(line.vault_id);
        return { ...line, names: { ...line.names, unlistedFolders: place.members.length - place.folders.length } };
      });
      return { ...found, hits: found.hits.filter(hit => held(hit.vault_id)), vaults: [...coverage, ...away] };
    } catch (error) {
      if (signal?.aborted) return empty;
      throw error;
    } finally {
      if (nameSearch === search) nameSearch = null;
    }
  }

  function cancelFind(id) {
    if (typeof id === 'string' && id === nameSearch?.id) nameSearch.controller.abort();
  }

  return {
    ...verbs,
    importPageXml: (id, path) => leased(() => importPageXml(id, path)),
    decidePageXml: (...args) => leased(() => verbs.decidePageXml(...args)),
    searchReadiness: id => described(id, 'searchReadiness'),
    searchPlan: id => described(id, 'searchPlan'),
    pauseBlocking,
    preparationTask,
    rebuildIndex,
    find,
    cancelFind,
    // With a run id, Resume of that run (a recovery view); without, Run of the task's whole scope.
    run: (id, taskId, target) => {
      if (asking) return Promise.reject(new BrowseRefused(ONE_QUESTION));
      const args = { taskId, ...runTarget(target) };
      return confirmed(id, 'askRun', args, () => call(id, 'run', args));
    },
    sample: (id, taskId, candidates, sampleTarget) => confirmed(id, 'askSample', {
      taskId, ...(candidates === undefined ? {} : { candidates }), ...(sampleTarget === undefined ? {} : { sampleTarget }),
    }, () => verbs.sample(id, taskId, candidates, sampleTarget)),
    // A retry starts a run, so it is asked about like Run: main's own question governs a model outside this Mac.
    retryItems: async (id, ...values) => { const args = retryArgs(...values); return confirmed(id, 'askRetry', args, () => call(id, 'retryItems', args)); },
    tick,
    startSchedule() { if (!timer) { timer = setInterval(() => { void tick(); }, every); timer.unref?.(); } },
    stopSchedule() { clearInterval(timer); timer = null; },
  };
}

// The window's verbs. Most carry a vault id first; every call is validated as coming from the
// trusted main frame. The tick is not one of them, and these are not in BROWSE_ACTIONS, so the
// headless content broker does not reach them.
export function installTaskIpc({ ipcMain, validateMain, authority }) {
  const channels = [['rebuildIndex', []], ['pauseBlocking', []], ['find', ['request']], ['cancelFind', []], ['importPageXml', ['path']], ...Object.entries(VERBS)];
  return channels.map(([verb, names]) => {
    const channel = `mediawell:task-${verb}`;
    ipcMain.handle(channel, (event, ...args) => {
      validateMain(event);
      if (args.length < 1 || args.length > names.length + 1) throw new TypeError('Invalid task request.');
      if (verb === 'itemRecord' && args[2] !== undefined && (!Number.isInteger(args[2]) || args[2] < 1 || args[2] > 10_000)) {
        throw new TypeError('Invalid task request.');
      }
      return authority[verb](...args);
    });
    return channel;
  });
}
