const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('packaged journeys select Library before waiting for catalogue rows from Browse', async () => {
  const context = { require, module: {exports: {}}, setTimeout, clearTimeout };
  const source = fs.readFileSync(path.join(__dirname, '../mediawell-smoke-journeys.cjs'), 'utf8');
  vm.runInNewContext(source + '\nmodule.exports.viewsForTest = views;', context);
  let current = 'browse';
  const commands = [];
  const window = {webContents: {
    send(channel, command) {
      assert.equal(channel, 'mediawell:command');
      commands.push(command);
      current = command.slice('view-'.length);
    },
    async executeJavaScript(code) {
      if (code.includes('.recording-row')) {
        assert.equal(current, 'library', 'Library must be selected before its rows are observed');
        return true;
      }
      if (code.includes('.mw-app.mw-view-')) return code.includes('mw-view-' + current);
      return {heading: current, text: 100};
    },
  }};
  const seen = await context.module.exports.viewsForTest(window, 3);
  assert.equal(commands[0], 'view-library');
  assert.deepEqual(Object.keys(seen).sort(), ['library', 'media', 'research']);
  assert.equal(current, 'library');
});
