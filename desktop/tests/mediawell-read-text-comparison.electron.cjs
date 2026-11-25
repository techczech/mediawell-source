'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const readline = require('node:readline');
const { pathToFileURL } = require('node:url');

const repo = path.resolve(__dirname, '../..');

// Run the same loopback Polyscriptor protocol fixture used by the engine tests.
async function readers(runtime, root) {
  const child = runtime.launch(runtime.spec.executable, [...runtime.spec.prefix, '-c', `
import json
import sys
from threading import Event
sys.path.insert(0, sys.argv[1])
from tests.test_polyscriptor import fake_server, OFFER

def trace(model, method, route, status):
    with open(sys.argv[2], 'a', encoding='utf-8') as log:
        print(json.dumps([model, method, route, status]), file=log)

with fake_server(OFFER | {'id': 'reader-a', 'name': 'Reader A'}, 'Amber lighthouse', on_reply=trace) as (_, a):
    with fake_server(OFFER | {'id': 'reader-b', 'name': 'Reader B'}, 'Cobalt harbour', on_reply=trace) as (_, b):
        print(json.dumps([a, b]), flush=True)
        Event().wait()
`, repo, path.join(root, 'fake-http.log')], { ...runtime.spec.env, SESSION_SEARCH_DATA: path.join(root, 'fake-data') });
  return new Promise((resolve, reject) => {
    const lines = readline.createInterface({ input: child.stdout });
    const timer = setTimeout(() => finish(new Error('The fake readers did not start.')), 15_000);
    const finish = (error, value) => {
      clearTimeout(timer);
      lines.close();
      child.off('exit', exited);
      if (error) reject(error); else resolve(value);
    };
    const exited = code => finish(new Error(`The fake readers exited with ${code}.`));
    child.once('exit', exited);
    lines.once('line', line => {
      try {
        const origins = JSON.parse(line);
        assert.equal(origins.length, 2);
        assert.ok(origins.every(origin => /^http:\/\/127\.0\.0\.1:\d+$/.test(origin)));
        finish(null, origins);
      } catch (error) { finish(error); }
    });
  });
}

async function compare({ window, runtime, support, root }) {
  const originals = path.join(root, 'originals');
  const record = path.join(root, 'record');
  await fs.mkdir(originals);
  await fs.mkdir(record);
  const photo = await fs.readFile(path.join(repo, 'desktop/teaching-example/synthetic-harbour-map.png'));
  await fs.writeFile(path.join(originals, 'sample.png'), photo);
  await fs.writeFile(path.join(originals, 'other.png'), photo);
  const { registerKeptVault } = await import('../mediawell-vaults.mjs');
  const vaultId = 'f'.repeat(32);
  await registerKeptVault(support, { id: vaultId, name: 'Reading fixture', folder: originals, record });

  const origins = await readers(runtime, root);
  const models = [];
  for (const [index, origin] of origins.entries()) {
    const response = await runtime.request('/api/desktop/polyscriptor/save', {
      method: 'POST', body: { id: 'ps-' + String(index + 1).repeat(32), label: `Fixture desk ${index + 1}`, origin, local: true },
    });
    assert.equal(response.status, 200, 'The engine must verify the fake local reader.');
    const saved = await response.json();
    models.push(saved.models[0].ref);
  }
  const js = code => window.webContents.executeJavaScript(code);
  const until = async (condition, description) => {
    const deadline = Date.now() + 25_000;
    do {
      if (await js(condition)) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    const detail = await js('document.body.innerText.slice(-600)');
    throw new Error(`Timed out waiting for ${description}. ${detail}`);
  };
  const click = (label, within = 'body') => until(`(() => {
    const button = Array.from(document.querySelectorAll(${JSON.stringify(within + ' button')}))
      .find(button => !button.disabled && button.textContent.trim() === ${JSON.stringify(label)});
    if (button) button.click();
    return !!button;
  })()`, label);
  const select = (selector, value) => until(`(() => {
    const select = document.querySelector(${JSON.stringify(selector)});
    const option = select && Array.from(select.options).find(option => option.value === ${JSON.stringify(value)});
    if (!option || option.disabled || select.disabled) return false;
    select.value = option.value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`, `selecting ${selector}`);
  const taskCall = (verb, ...args) => js(`window.archiveDesktop.tasks[${JSON.stringify(verb)}](...${JSON.stringify([vaultId, ...args])})`);

  await window.loadURL(runtime.origin);
  await until(`(() => {
    const card = [...document.querySelectorAll('.vs-card')].find(card => card.querySelector('b')?.textContent === 'Reading fixture');
    if (card && !card.disabled) { card.click(); return true; }
    return false;
  })()`, 'opening the fixture vault');
  await click('Process and triage', '.vf-places');
  await click('New task');
  await select('.pt-task-main select:has(option[value="read_text"])', 'read_text');
  await select('.pt-task-needs label:first-of-type select', models[0].id.split('/')[0]);
  await select('.pt-task-needs label:last-of-type select', `${models[0].source}:${models[0].id}`);
  const samplePath = `[...document.querySelectorAll('.pt-task-main select option')].find(option => option.value.endsWith('/sample.png'))?.value`;
  await until(samplePath, 'the sample in the vault');
  const picture = await js(samplePath);
  assert.ok(picture?.endsWith('/sample.png'));
  await select('.pt-task-main select:has(option[value=' + JSON.stringify(picture) + '])', picture);

  const firstReading = async () => {
    await click('Try on a sample');
    await until(`document.querySelector('[aria-label="Sample page"] img')?.naturalWidth > 0`, 'the source preview');
    await until(`document.querySelector('[aria-labelledby="sample-candidate-A"]')?.textContent.includes('Amber lighthouse')`, 'the first reading');
  };
  const ledger = pathToFileURL(path.join(support, 'vaults/indexes', vaultId, 'session-search.sqlite3'));
  // Apple's SQLite needs to reopen WAL side files. Query-only still prevents table writes.
  ledger.searchParams.set('mode', 'rw');
  const rasterCount = () => Number(execFileSync('/usr/bin/sqlite3', [
    '-cmd', 'PRAGMA query_only=ON', ledger.href, 'SELECT count(*) FROM task_comparison_page',
  ], { encoding: 'utf8' }).trim());
  await firstReading();
  assert.equal(rasterCount(), 1);
  await click('Back to task');
  await until(`!!document.querySelector('[aria-label="Define the work"]')`, 'returning to the task');
  assert.equal(rasterCount(), 0, 'Back releases the first comparison raster.');
  await firstReading();
  await select('.pt-recognition-controls select', JSON.stringify([models[1].source, models[1].id]));
  await click('Compare another model');
  await until(`document.querySelector('[aria-labelledby="sample-candidate-B"]')?.textContent.includes('Cobalt harbour')`, 'the second reading');
  assert.ok(await js(`document.querySelector('[aria-labelledby="sample-candidate-A"]')?.textContent.includes('Amber lighthouse')`));
  const [task] = await taskCall('list');
  assert.equal(task.output.kind, 'read_text');
  assert.deepEqual((await taskCall('reviewItems', task.id)).items, []);
  await click('Use this one', '[aria-labelledby="sample-candidate-B"]');
  assert.deepEqual((await taskCall('get', task.id)).model, models[0], 'Selecting B stays in the draft.');
  assert.deepEqual((await taskCall('reviewItems', task.id)).items, []);

  await click('Run on this page');
  await click('Review 1 proposal');
  await until(`document.querySelector('[aria-label="Review results"]')?.textContent.includes('Cobalt harbour')`, 'B in Review');
  const pending = (await taskCall('reviewItems', task.id)).items;
  assert.deepEqual(pending.map(item => item.path), [picture], 'Only the sampled picture reached Review.');
  assert.deepEqual((await taskCall('itemRecord', picture)).accepted, []);
  await click('Accept reading');
  await until(`window.archiveDesktop.tasks.itemRecord(${JSON.stringify(vaultId)}, ${JSON.stringify(picture)})
    .then(record => record.accepted.some(entry => entry.text === 'Cobalt harbour\\nPaper boat'))`, 'the accepted reading');
  assert.deepEqual((await taskCall('reviewItems', task.id)).items, []);
  assert.deepEqual(await fs.readFile(path.join(originals, 'sample.png')), photo);
  return { readings: 2, queued: 1, acceptedThroughReview: 1 };
}

module.exports = { compare };
