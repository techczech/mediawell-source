'use strict';
// The Files record hooks (web/src/files-record-reads.ts) with deterministic React hooks and a synthetic bridge.
// Each render is driven by hand, so a test can look at the render right after a change, before any effect runs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const ts = require('../../web/node_modules/typescript');
const source = fs.readFileSync(path.join(__dirname, '../../web/src/files-record-reads.ts'), 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const flush = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };
const record = (name, original = 'available') => ({ path: `v1/${name}`, kind: 'image', original, checked: original === 'available', accepted: [{ field: 'description', text: `About ${name}`, model: 'm', provider: null, instructionVersion: 'd.1', generatedAt: '' }], pending: 0, tags: { person: [], machine: [] }, notes: '', revision: null });

function harness(answer = name => Promise.resolve(record(name)), captions = async () => ({})) {
  let slots = [], cursor = 0, pending = [];
  const calls = [];
  const react = {
    useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = initial; return [slots[i], v => { slots[i] = typeof v === 'function' ? v(slots[i]) : v; }]; },
    useRef(initial) { const i = cursor++; return slots[i] ?? (slots[i] = { current: initial }); },
    useCallback(fn, deps) { const i = cursor++; if (!slots[i] || deps.some((d, n) => d !== slots[i].deps[n])) slots[i] = { fn, deps }; return slots[i].fn; },
    useEffect(fn, deps) { const i = cursor++; if (!slots[i] || deps.some((d, n) => d !== slots[i].deps[n])) pending.push(() => { slots[i]?.clean?.(); slots[i] = { deps, clean: fn() }; }); },
  };
  const bridge = {
    itemRecord: (vault, at) => { calls.push(`${vault}:${at}`); return answer(at.split('/').pop()); },
    recordStates: captions,
  };
  const context = { exports: {}, require(name) {
    if (name === 'react') return react;
    if (name === './tasks-api') return { taskBridge: () => bridge };
    if (name === './vault-api') return { plural: (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`, vaultPath: (_view, item) => item.path, vaultRefusal: (_e, fallback) => fallback };
    throw Error(name);
  } };
  vm.runInNewContext(js, context);
  const hooks = context.exports;
  /** One render, without running effects. */
  const render = (vault, at) => { cursor = 0; return hooks.useItemRecord(vault, at, ''); };
  /** Render, run its effects, let answers arrive, and render again. */
  const settle = async (vault, at) => { render(vault, at); for (const fn of pending.splice(0)) fn(); await flush(); return render(vault, at); };
  const unmount = () => { for (const slot of slots) slot?.clean?.(); slots = []; pending = []; };
  const visibleCaptions = () => {
    cursor = 0;
    const result = hooks.useRecordCaptions('v1', { folders: [] }, '');
    for (const fn of pending.splice(0)) fn();
    return result;
  };
  return { render, settle, unmount, calls, visibleCaptions };
}

test('the first render after choosing another original is Reading, never the previous record under the new name', async () => {
  const h = harness();
  const first = await h.settle('v1', 'v1/Canal-01.jpg');
  assert.equal(first.state, 'ready');
  assert.equal(first.record.accepted[0].text, 'About Canal-01.jpg');
  const next = h.render('v1', 'v1/Street-02.jpg');     // before any effect has run
  assert.equal(next.state, 'loading');
  assert.equal('record' in next, false, 'nothing of Canal-01.jpg is shown for Street-02.jpg');
  const read = await h.settle('v1', 'v1/Street-02.jpg');
  assert.equal(read.record.accepted[0].text, 'About Street-02.jpg');
  assert.equal(h.render('v2', 'v1/Street-02.jpg').state, 'loading', 'another vault is another record');
  h.unmount();
});

test('a late answer for the previous original is not shown for the next one', async () => {
  let release;
  const h = harness(name => name === 'Canal-01.jpg' ? new Promise(resolve => { release = () => resolve(record(name)); }) : Promise.resolve(record(name)));
  h.render('v1', 'v1/Canal-01.jpg');
  const shown = await h.settle('v1', 'v1/Street-02.jpg');
  release(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(shown.record.accepted[0].text, 'About Street-02.jpg');
  assert.equal(h.render('v1', 'v1/Street-02.jpg').record.accepted[0].text, 'About Street-02.jpg');
  h.unmount();
});

test('leaving Files and coming back reads the record again, including one whose folder is away', async () => {
  const h = harness(name => Promise.resolve(record(name, 'away')));
  assert.equal((await h.settle('v1', 'v1/Canal-01.jpg')).record.original, 'away');
  h.unmount();
  const back = await h.settle('v1', 'v1/Canal-01.jpg');
  assert.equal(back.state, 'ready');
  assert.equal(back.record.accepted[0].text, 'About Canal-01.jpg');
  assert.equal(h.calls.length, 2);
  h.unmount();
});

test('no selection is no read', async () => {
  const h = harness();
  assert.equal((await h.settle('v1', null)).state, 'none');
  assert.equal(h.calls.length, 0);
});


test('rapidly scrolling captions sends only the current viewport after the in-flight read', async () => {
  const pending = [];
  const h = harness(undefined, (_vault, paths) => new Promise(resolve => pending.push({ paths: [...paths], resolve })));
  const captions = h.visibleCaptions();
  for (let row = 0; row < 100; row++) captions.want([{ path: `v1/Archive-${row}.png` }]);
  assert.equal(pending.length, 1, 'an in-flight IPC allows no queue of obsolete viewports');
  pending.shift().resolve({});
  await flush();
  assert.deepEqual(pending[0].paths, ['v1/Archive-99.png']);
  captions.want([{ path: 'v1/Archive-after-scroll.png' }]);
  h.unmount();
  pending.shift().resolve({});
  await flush();
  assert.equal(pending.length, 0, 'leaving the vault drops unsent caption reads');
});
