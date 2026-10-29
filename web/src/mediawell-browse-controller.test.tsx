// Hook-level scenarios for the folder gallery controller (the real useBrowse hook, real reducer, real
// React) against a fake engine whose every channel can be held and released by hand: page, state,
// availability, stop, resume, and the native open and close calls. Never imported by the application
// entry. Each scenario returns plain data; desktop/tests/mediawell-browse-controller.electron.cjs asserts it.
import { createRoot, type Root } from 'react-dom/client';
import { useBrowse } from './mediawell-browse-controller';
import { countLabel } from './mediawell-browse-state';

const w = window as any;
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const until = async (check: () => unknown, what: string, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (check()) return; await wait(10); } throw new Error('Timed out waiting for ' + what); };
const hex = (n: number, width: number) => n.toString(16).padStart(width, '0');
const ID = 'a'.repeat(32);
const C = (n: number) => hex(n, 40);

const loc = (over: any = {}) => ({ locationId: ID, engineEpoch: 'e1', name: 'Synthetic', displayPath: '/synthetic', discovery: 'running', inventoryComplete: false, foundCount: 0, foundBytes: 100, skipped: 0, limitReached: false, ...over });
const item = (n: number, over: any = {}) => ({ locationId: ID, itemId: hex(n, 32), revision: 'c'.repeat(64), name: `p${n}.png`, folder: '', kind: 'image', availability: 'available', sizeBytes: 1000, width: null, height: null, duration: null, catalogueId: null, previewState: 'not-prepared', ...over });
const page = (items: any[], over: any = {}) => ({ locationId: ID, engineEpoch: 'e1', items, cursor: C(items.length), foundCount: items.length, discovery: 'running', inventoryComplete: false, ...over });
const ok = (body: unknown) => ({ status: 200, body });
const gone = () => ({ status: 404, body: { detail: 'This folder or item is not open in MediaWell. Open the folder again.' } });

function defaults() {
  w.loc = loc();
  w.honourAbort = false;
  w.hold = {};
  w.pending = [];
  w.log = [];
  w.closedIds = [];
  w.respond = {
    page: () => ok(page([])),
    state: () => ok(w.loc),
    availability: () => ok({ locationId: ID, engineEpoch: 'e1', root: 'available' }),
    stop: () => ok({ ...w.loc, discovery: 'stopping' }),
    resume: () => ok({ ...w.loc, discovery: 'running' }),
  };
  w.openImpl = () => Promise.resolve({ opened: true, location: w.loc });
}

const channelOf = (url: string) => /\/items\?/.test(url) ? 'page' : /\/availability$/.test(url) ? 'availability' : /\/stop$/.test(url) ? 'stop' : /\/resume$/.test(url) ? 'resume' : 'state';
w.fetch = (url: string, options: any) => {
  const channel = channelOf(String(url));
  const cursor = /cursor=([0-9a-f]{40})/.exec(String(url))?.[1] ?? null;
  w.log.push({ channel, url: String(url), cursor, t: Date.now() });
  const reply = (r: { status: number; body: unknown }) => new Response(JSON.stringify(r.body), { status: r.status });
  if (w.hold[channel] > 0) {
    w.hold[channel]--;
    return new Promise((resolve, reject) => {
      const entry: any = { channel, url: String(url), cursor, signal: options?.signal, aborted: false, resolve: (r: any) => resolve(reply(r)) };
      if (options?.signal && w.honourAbort) options.signal.addEventListener('abort', () => { entry.aborted = true; reject(new DOMException('Aborted', 'AbortError')); });
      w.pending.push(entry);
    });
  }
  return Promise.resolve(reply(w.respond[channel](cursor, String(url))));
};
w.archiveDesktop = { browse: {
  openFolder: () => w.openImpl(),
  close: (id: string) => { w.closedIds.push(id); return Promise.resolve({ locationId: id, revoked: true }); },
} };

let root: Root | null = null;
function Probe() { const b = useBrowse([]); w.b = b; return <div id="probe">{b.active ? countLabel(b.active, b.visible.length, b.state.query) : 'none'}</div>; }
const mount = () => { w.b = null; root = createRoot(document.getElementById('root')!); root.render(<Probe />); };
const unmount = () => { root?.unmount(); root = null; };
async function fresh() { unmount(); await wait(20); defaults(); mount(); await until(() => w.b, 'hook'); }
const pageCalls = () => w.log.filter((entry: any) => entry.channel === 'page').length;
const snapshot = () => ({ disconnected: w.b.active.disconnected, failure: w.b.active.failure, discovery: w.b.active.discovery, held: w.b.active.items.length, root: w.b.active.root });

w.scenarios = {
  // SPEC-1: a finished non-empty inventory ends the pump. Running and stopping polls and the draining of remaining pages stay.
  async terminal() {
    await fresh();
    w.loc = loc({ discovery: 'complete', inventoryComplete: true, foundCount: 3 });
    w.respond.page = (cursor: string | null) => cursor === null
      ? ok(page([item(1), item(2)], { cursor: C(2), foundCount: 3, discovery: 'complete', inventoryComplete: true }))
      : ok(page([item(3)], { cursor: null, foundCount: 3, discovery: 'complete', inventoryComplete: true }));
    await w.b.openFolder();
    await until(() => w.b.active?.items.length === 3, 'three rows');
    await wait(120);
    const atComplete = pageCalls();
    await wait(800);
    return { atComplete, after: pageCalls(), label: document.getElementById('probe')!.textContent };
  },
  async running() {
    await fresh();
    await w.b.openFolder();
    await wait(1100);
    const whileRunning = pageCalls();
    w.respond.page = (cursor: string | null) => ok(page([item(1)], { cursor: null, foundCount: 1, discovery: 'complete', inventoryComplete: true }));
    w.loc = loc({ discovery: 'complete', inventoryComplete: true, foundCount: 1 });
    await until(() => w.b.active.items.length === 1, 'the row that arrives while running');
    await wait(120);
    const atComplete = pageCalls();
    await wait(600);
    return { whileRunning, atComplete, after: pageCalls() };
  },
  async stopped() {
    await fresh();
    w.respond.page = () => ok(page([], { discovery: 'stopped' }));
    await w.b.openFolder();
    await wait(700);
    return { calls: pageCalls() };
  },
  // SPEC-2: discovery complete is not the same as every page loaded; the engine's bytes replace the opening snapshot.
  async incomplete() {
    await fresh();
    w.loc = loc({ foundBytes: 100 });
    const done = loc({ discovery: 'complete', inventoryComplete: true, foundCount: 5, foundBytes: 5000 });
    w.respond.state = () => ok(done);
    w.respond.page = () => ok(page([item(1)], { cursor: C(1), foundCount: 5, discovery: 'complete', inventoryComplete: true }));
    await w.b.openFolder();
    await until(() => w.b.active?.items.length === 1, 'the first row');
    w.hold.page = 1; // the next page stays outstanding while the label is read
    await wait(400);
    const a = w.b.active;
    return { label: countLabel(a, 1, ''), filtered: countLabel(a, 1, 'p1'), held: a.items.length, found: a.foundCount, foundBytes: a.foundBytes, retrieved: a.retrieved ?? null };
  },
  // SPEC-3: a reply that started before a revocation can never undo it, on any channel, in any arrival order.
  async late(channel: 'page' | 'state' | 'stop' | 'resume') {
    await fresh();
    if (channel === 'resume') { w.loc = loc({ discovery: 'stopped', inventoryComplete: false }); w.respond.page = () => ok(page([item(1)], { discovery: 'stopped' })); }
    if (channel === 'page') w.respond.page = () => ok(page([item(1)]));
    if (channel === 'state') w.hold.state = 1; // the first check on open stays outstanding
    if (channel === 'page') w.hold.page = 1;
    await w.b.openFolder();
    if (channel === 'stop' || channel === 'resume') { await until(() => w.b.active?.discovery, 'open'); await wait(100); w.hold[channel] = 1; void w.b[channel](); }
    await until(() => w.pending.some((entry: any) => entry.channel === channel), `${channel} request outstanding`);
    w.respond.state = () => gone();
    w.respond.availability = () => gone();
    w.b.activate('catalogue');
    await wait(30);
    w.b.activate(ID);
    await until(() => w.b.active?.disconnected === true, 'the revocation verdict');
    const aborted = w.pending.find((entry: any) => entry.channel === channel)?.signal?.aborted ?? null;
    const body = channel === 'page' ? page([item(1), item(2)]) : loc({ discovery: channel === 'stop' ? 'stopping' : 'running' });
    w.pending.find((entry: any) => entry.channel === channel).resolve(ok(body));
    await wait(200);
    return { channel, ...snapshot(), aborted };
  },
  // SPEC-3: with abort honoured, superseded requests are cancelled rather than left to finish.
  async superseded() {
    await fresh();
    w.honourAbort = true;
    w.hold.page = 1;
    await w.b.openFolder();
    await until(() => w.pending.some((entry: any) => entry.channel === 'page'), 'page outstanding');
    w.respond.state = () => gone();
    w.respond.availability = () => gone();
    w.b.activate('catalogue');
    await wait(30);
    w.b.activate(ID);
    await until(() => w.b.active?.disconnected === true, 'verdict');
    await wait(60);
    const entry = w.pending.find((candidate: any) => candidate.channel === 'page');
    return { signalPresent: !!entry.signal, aborted: entry.aborted, disconnected: w.b.active.disconnected };
  },
  // SPEC-5: what the page opened is closed when the page goes away; a late grant for a gone page is closed at once.
  async unmount() {
    await fresh();
    w.honourAbort = true;
    w.hold.page = 1;
    await w.b.openFolder();
    await until(() => w.pending.some((entry: any) => entry.channel === 'page'), 'page outstanding');
    await wait(300);
    const closedWhileMounted = w.closedIds.slice();
    unmount();
    await wait(80);
    const entry = w.pending.find((candidate: any) => candidate.channel === 'page');
    return { closedWhileMounted, closed: w.closedIds.slice(), signalPresent: !!entry.signal, aborted: entry.aborted };
  },
  async lateGrant() {
    await fresh();
    let grant: (value: unknown) => void = () => {};
    w.openImpl = () => new Promise(resolve => { grant = resolve; });
    const opening = w.b.openFolder();
    await wait(30);
    unmount();
    await wait(30);
    grant({ opened: true, location: w.loc });
    await opening;
    await wait(60);
    return { closed: w.closedIds.slice() };
  },
  async pagehide() {
    await fresh();
    await w.b.openFolder();
    await until(() => w.b.active?.items !== undefined && w.b.state.order.includes(ID), 'open');
    window.dispatchEvent(new Event('pagehide'));
    await wait(50);
    return { closed: w.closedIds.slice() };
  },
  // SPEC-7 at the controller: a rejecting bridge shows the fixed text and keeps the collection; a cancel changes nothing.
  async refusal() {
    await fresh();
    w.respond.page = () => ok(page([item(1), item(2)], { cursor: null, foundCount: 2, discovery: 'complete', inventoryComplete: true }));
    await w.b.openFolder();
    await until(() => w.b.active?.items.length === 2, 'rows');
    w.openImpl = () => Promise.reject(new Error("Error invoking remote method 'mediawell:browse-open': BrowseRefused: Close a browsed folder before opening another."));
    await w.b.openFolder();
    await wait(60);
    const refused = { error: w.b.openError, held: w.b.active.items.length };
    w.openImpl = () => Promise.resolve({ opened: false });
    await w.b.openFolder();
    await wait(60);
    return { refused, cancelled: { error: w.b.openError, held: w.b.active.items.length, order: w.b.state.order.length } };
  },
};
w.ready = true;


w.scenarios.rootFailure = async (definitive = false, holdState = false) => {
  await fresh();
  w.loc = loc({ discovery: 'complete', inventoryComplete: true, foundCount: 1 });
  w.respond.page = () => ok(page([item(1)], { cursor: null, discovery: 'complete', inventoryComplete: true, foundCount: 1 }));
  await w.b.openFolder();
  await until(() => w.b.active?.root === 'available', 'initial checked availability');
  await wait(60);
  if (holdState) w.hold.state = 1;
  w.respond.availability = () => definitive ? gone() : new Response('{}', { status: 503 });
  w.b.recheck();
  await wait(150);
  const during = snapshot();
  for (const entry of w.pending.filter((p: any) => p.channel === 'state')) entry.resolve(ok(w.loc));
  await wait(80);
  return { during, after: snapshot() };
};
w.scenarios.stateFailureHeldRoot = async () => {
  await fresh();
  w.loc = loc({ discovery: 'complete', inventoryComplete: true, foundCount: 1 });
  w.respond.page = () => ok(page([item(1)], { cursor: null, discovery: 'complete', inventoryComplete: true, foundCount: 1 }));
  await w.b.openFolder();
  await until(() => w.b.active?.root === 'available', 'initial checked availability');
  await wait(60);
  w.hold.availability = 1;
  w.respond.state = () => gone();
  w.b.recheck();
  await until(() => w.pending.some((p: any) => p.channel === 'availability'), 'held root');
  await wait(150);
  const during = snapshot();
  w.pending.find((p: any) => p.channel === 'availability').resolve(ok({ locationId: ID, engineEpoch: 'e1', root: 'available' }));
  await wait(80);
  return { during, after: snapshot() };
};

w.scenarios.statusFailureKeepsRootAnswer = async () => {
  await fresh();
  w.loc = loc({ discovery: 'complete', inventoryComplete: true, foundCount: 1 });
  w.respond.page = () => ok(page([item(1)], { cursor: null, discovery: 'complete', inventoryComplete: true, foundCount: 1 }));
  await w.b.openFolder();
  await until(() => w.b.active?.root === 'available', 'initial checked root');
  await wait(60);
  w.respond.state = () => new Response(JSON.stringify({ detail: 'Status temporarily unavailable.' }), { status: 500 });
  w.respond.availability = () => ok({ locationId: ID, engineEpoch: 'e1', root: 'unavailable' });
  w.b.recheck();
  await wait(150);
  return snapshot();
};
