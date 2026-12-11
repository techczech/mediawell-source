'use strict';
// The Your vaults screen with two bundled examples. VaultsScreen is a plain function component (no hooks), so
// it is called directly and the elements it returns are walked: which links and cards it offers, in what words,
// and what each does. The screen's source is bundled with esbuild from web/node_modules; css is ignored.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const vm = require('node:vm');
const web = path.resolve(__dirname, '../../web');
const webRequire = createRequire(path.join(web, 'package.json'));

function load() {
  const esbuild = webRequire('esbuild');
  const built = esbuild.buildSync({
    entryPoints: [path.join(web, 'src/vaults-screen.tsx')], bundle: true, write: false, platform: 'node', format: 'cjs',
    jsx: 'automatic', loader: { '.css': 'empty' }, packages: 'external', absWorkingDir: web, logLevel: 'silent',
  });
  const module = { exports: {} };
  vm.runInNewContext(built.outputFiles[0].text, { module, exports: module.exports, require: webRequire, process }, { filename: 'vaults-screen.bundle.cjs' });
  return module.exports.VaultsScreen;
}

// Every element in a returned tree, parents first. Function components other than the root are not expanded:
// the screen's own buttons are children of AppWindow, so they are plain elements here.
function elements(node, out = []) {
  if (Array.isArray(node)) { for (const item of node) elements(item, out); return out; }
  if (!node || typeof node !== 'object' || !node.props) return out;
  out.push(node);
  elements(node.props.children, out);
  for (const key of ['location', 'status']) elements(node.props[key], out);
  return out;
}
const textOf = node => Array.isArray(node) ? node.map(textOf).join('') : typeof node === 'string' || typeof node === 'number' ? String(node) : node?.props ? textOf(node.props.children) : '';
const buttons = tree => elements(tree).filter(node => node.type === 'button').map(node => ({ text: textOf(node), cls: node.props.className ?? '', onClick: node.props.onClick, disabled: !!node.props.disabled }));

const session = (vaults = []) => ({ vaults, available: true, opening: null, listError: '', error: '', notes: [], reload() {}, clearError() {}, dismiss() {} });
const shell = { bindings: {}, onPalette() {}, onCheat() {}, onSettings() {}, heading: { current: null } };
const offer = (kind, name, short, extra = {}) => ({ kind, name, short, onOpen() { calls.push('open ' + kind); }, onRemove() { calls.push('remove ' + kind); }, disabled: false, isOpen: false, ...extra });
const teaching = extra => offer('teaching', 'Synthetic teaching example', 'synthetic teaching example', extra);
const newspaper = extra => offer('newspaper', 'Old newspaper photographs, 1890–1946', 'old newspaper photographs', extra);
let calls = [];
const render = (props) => load()({ session: session(), shell, onNew() {}, onOpen() {}, earlier: [], ...props });

test('one example keeps the original wording and the original card', () => {
  calls = [];
  const none = buttons(render({ examples: [teaching()] }));
  assert.ok(none.some(b => b.text === 'Try it with an example vault'));
  const open = buttons(render({ examples: [teaching({ isOpen: true })], session: session([]) }));
  assert.ok(open.some(b => b.text === 'Remove example'));
  assert.ok(open.some(b => b.cls === 'vs-card' && b.text === 'Example vaultSynthetic teaching example'));
});

test('two examples are offered side by side, each named, and either can be opened', () => {
  calls = [];
  const list = buttons(render({ examples: [teaching(), newspaper()] }));
  const links = list.filter(b => b.cls === 'vs-link');
  assert.deepEqual(links.map(b => b.text), ['Try the example vault: synthetic teaching example', 'Try the example vault: old newspaper photographs']);
  links[1].onClick(); links[0].onClick();
  assert.deepEqual(calls, ['open newspaper', 'open teaching']);
});

test('an open example is a card and has its own Remove; the other stays offered', () => {
  calls = [];
  const list = buttons(render({ examples: [teaching(), newspaper({ isOpen: true })], session: session([]) }));
  const cards = list.filter(b => b.cls === 'vs-card');
  assert.deepEqual(cards.map(b => b.text), ['Example vaultOld newspaper photographs, 1890–1946']);
  const links = list.filter(b => b.cls === 'vs-link').map(b => b.text);
  assert.deepEqual(links, ['Try the example vault: synthetic teaching example', 'Remove example: old newspaper photographs']);
  list.find(b => b.text.startsWith('Remove example')).onClick(); cards[0].onClick();
  assert.deepEqual(calls, ['remove newspaper', 'open newspaper']);
});

test('both examples open at once show two cards; disabled holds every example control', () => {
  const list = buttons(render({ examples: [teaching({ isOpen: true, disabled: true }), newspaper({ isOpen: true, disabled: true })], session: session([]) }));
  assert.equal(list.filter(b => b.cls === 'vs-card').length, 2);
  assert.ok(list.filter(b => b.cls === 'vs-link' || b.cls === 'vs-card').every(b => b.disabled));
});

test('no examples offered: no example controls, and the first-run screen still invites a vault', () => {
  const list = buttons(render({ examples: [] }));
  assert.ok(!list.some(b => /example/i.test(b.text)));
  assert.ok(list.some(b => b.text === 'New vault…'));
});
