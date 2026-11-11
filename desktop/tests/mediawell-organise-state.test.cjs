'use strict';
// The saved-organisation hook (web/src/organise-state.ts) with deterministic React hooks and a synthetic bridge.
// Explore is one screen reused across vaults, so a change answered late for one vault must never land on another.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const ts = require('../../web/node_modules/typescript');
const source = fs.readFileSync(path.join(__dirname, '../../web/src/organise-state.ts'), 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const flush = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };
const GALLERY = name => ({ id: `${name}`.padEnd(16, '0').slice(0, 16), type: 'gallery', name, created_at: '2026-11-11T09:00:00Z', updated_at: '2026-11-11T09:00:00Z' });

function harness(bridge) {
  let slots = [], cursor = 0, pending = [];
  const react = {
    useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = initial; return [slots[i], v => { slots[i] = typeof v === 'function' ? v(slots[i]) : v; }]; },
    useRef(initial) { const i = cursor++; return slots[i] ?? (slots[i] = { current: initial }); },
    useCallback(fn, deps) { const i = cursor++; if (!slots[i] || deps.some((d, n) => d !== slots[i].deps[n])) slots[i] = { fn, deps }; return slots[i].fn; },
    useEffect(fn, deps) { const i = cursor++; if (!slots[i] || deps.some((d, n) => d !== slots[i].deps[n])) pending.push(() => { slots[i]?.clean?.(); slots[i] = { deps, clean: fn() }; }); },
  };
  const context = { exports: {}, require(name) {
    if (name === 'react') return react;
    if (name === './tasks-api') return { taskBridge: () => bridge };
    if (name === './vault-api') return { vaultRefusal: (error, fallback) => String(error?.message ?? '').split('BrowseRefused: ').pop() || fallback };
    throw Error(name);
  } };
  vm.runInNewContext(js, context);
  const render = vault => { cursor = 0; return context.exports.useOrganisations(vault); };
  const settle = async vault => { render(vault); for (const fn of pending.splice(0)) fn(); await flush(); return render(vault); };
  return { render, settle };
}

function bridgeOf() {
  const files = { A: { entries: [GALLERY('Alpha')], revision: 'ra' }, B: { entries: [GALLERY('Beta')], revision: 'rb' } };
  const gates = [];
  const held = () => new Promise(resolve => gates.push(resolve));
  const bridge = {
    organisations: async vault => structuredClone(files[vault]),
    saveOrganisation: async (vault, entry, revision) => { await held(); const made = { ...GALLERY(entry.name) }; files[vault] = { entries: [...files[vault].entries, made], revision: `${revision}+` }; return { ...structuredClone(files[vault]), entry: made }; },
    removeOrganisation: async (vault, id, revision) => { await held(); files[vault] = { entries: files[vault].entries.filter(e => e.id !== id), revision: `${revision}-` }; return structuredClone(files[vault]); },
  };
  return { bridge, release: () => gates.splice(0).forEach(go => go()) };
}

for (const verb of ['save', 'remove']) {
  test(`a ${verb} answered after switching to another vault leaves that vault's organisation alone`, async () => {
    const { bridge, release } = bridgeOf();
    const h = harness(bridge);
    const onA = await h.settle('A');
    assert.deepEqual(onA.saved.entries.map(e => e.name), ['Alpha']);
    const late = verb === 'save' ? onA.save({ type: 'gallery', name: 'Late' }) : onA.remove(onA.saved.entries[0].id);
    const onB = await h.settle('B');                       // the person moved to vault B; its organisation is read
    assert.deepEqual(onB.saved.entries.map(e => e.name), ['Beta']);
    release();
    const outcome = await late;
    await flush();
    const after = h.render('B');
    assert.deepEqual(after.saved.entries.map(e => e.name), ['Beta'], 'vault A\'s answer is not installed in vault B');
    assert.equal(after.saved.revision, 'rb');
    assert.ok(outcome !== undefined, 'the caller still gets its own outcome');
  });
}

test('a save on the same vault installs its answer; one overtaken by a reload reads the file again', async () => {
  const { bridge, release } = bridgeOf();
  const h = harness(bridge);
  const first = await h.settle('A');
  const saving = first.save({ type: 'gallery', name: 'Kept' });
  release();
  assert.equal((await saving).name, 'Kept');
  await flush();
  assert.deepEqual(h.render('A').saved.entries.map(e => e.name), ['Alpha', 'Kept']);
  assert.equal(h.render('A').saved.revision, 'ra+');
  // A reload starts while a second save is on its way: the save's answer is not trusted over it, the file is read again.
  const second = h.render('A').save({ type: 'gallery', name: 'Again' });
  const reading = h.render('A').reload();
  release();
  await second; await reading; await flush();
  assert.deepEqual(h.render('A').saved.entries.map(e => e.name), ['Alpha', 'Kept', 'Again']);
  assert.equal(h.render('A').saved.revision, 'ra++');
});
