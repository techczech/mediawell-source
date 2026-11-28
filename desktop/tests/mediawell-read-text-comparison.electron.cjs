'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const readline = require('node:readline');
const { pathToFileURL } = require('node:url');

const repo = path.resolve(__dirname, '../..');

// Run the same loopback Polyscriptor protocol fixture used by the engine tests.
async function readers(runtime, root) {
  const child = runtime.launch(runtime.spec.executable, [...runtime.spec.prefix, '-c', `
import json
import sys
from pathlib import Path
from threading import Event
sys.path.insert(0, sys.argv[1])
from tests.test_polyscriptor import fake_server, OFFER

def trace(model, method, route, status):
    with open(sys.argv[2], 'a', encoding='utf-8') as log:
        print(json.dumps([model, method, route, status]), file=log)

with fake_server(OFFER | {'id': 'reader-a', 'name': 'Reader A'}, 'Amber lighthouse', on_reply=trace) as (_, a):
    with fake_server(OFFER | {'id': 'reader-b', 'name': 'Reader B'}, 'Cobalt harbour', on_reply=trace) as (second, b):
        second.before_poll = lambda: setattr(second, 'mode', 'error' if Path(sys.argv[3]).exists() else 'success')
        print(json.dumps([a, b]), flush=True)
        Event().wait()
`, repo, path.join(root, 'fake-http.log'), path.join(root, 'reader-b-fails')], { ...runtime.spec.env, SESSION_SEARCH_DATA: path.join(root, 'fake-data') });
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

async function compare(context, { pdfReview = 0, benchmark = 0, externalEdit = false } = {}) {
  assert.equal(context.window.isVisible(), false, 'The comparison window stays hidden.');
  const { dialog } = require('electron');
  const showMessageBox = dialog.showMessageBox;
  const questions = [];
  let declinedB = false;
  dialog.showMessageBox = async (_window, question) => {
    questions.push(question);
    if (question.message === 'Send sample.png to Fixture desk 2?' && !declinedB) {
      declinedB = true;
      return { response: 0 };
    }
    const allowed = question.message === 'Turn off Local only for Reading fixture?' ||
      /^Send sample\.png to Fixture desk [12]\?$/.test(question.message) ||
      (pdfReview && question.message === `Send ${pdfReview} pages to Fixture desk 1?`);
    return { response: allowed ? 1 : 0 };
  };
  try {
    return await compareReadings(context, questions, pdfReview, benchmark, externalEdit);
  } finally {
    dialog.showMessageBox = showMessageBox;
  }
}

async function checkEngineSettings(window, host, readyOrigin) {
  const closedPort = await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
  assert.equal(await window.webContents.executeJavaScript("window.archiveDesktop.openSettings('models')"), true);
  const settings = host.settingsWindow();
  assert.equal(settings.isVisible(), false);
  const js = code => settings.webContents.executeJavaScript(code);
  const wait = async (code, description) => {
    const deadline = Date.now() + 15_000;
    do {
      if (await js(code)) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    assert.fail(`Settings did not show ${description}.`);
  };
  const section = '[data-purpose="engine-servers"]';
  const form = section + ' .mw-recognition-add';
  const click = label => wait(`(() => {
    const button = [...document.querySelectorAll('${section} button')].find(button => !button.disabled &&
      button.textContent === ${JSON.stringify(label)});
    if (button) button.click();
    return !!button;
  })()`, label);
  const fill = values => js(`(() => {
    const inputs = document.querySelectorAll('${form} input');
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    for (const [index, value] of Object.entries(${JSON.stringify(values)})) {
      set.call(inputs[index], value);
      inputs[index].dispatchEvent(new Event('input', { bubbles: true }));
    }
  })()`);
  try {
    await wait('document.readyState === "complete"', 'the Models window');
    await click('Add engine server…');
    await wait(`!!document.querySelector('${form}')`, 'the engine server form');
    assert.ok(await js(`document.querySelector('${form}').textContent.includes(
      'MultiWell asks you before every send to this server, including when the address is on this Mac. A vault set to Local only cannot use it.')`));
    assert.equal(await js(`document.querySelector('${form} select') === null`), true);
    const fields = await js(`[...document.querySelectorAll('${form} label')].map(label => {
      const { width, top } = label.getBoundingClientRect();
      return { width, top };
    })`);
    assert.equal(fields.length, 3);
    assert.ok(fields.every(field => field.width >= 300));
    assert.equal(new Set(fields.map(field => field.top)).size, 3);
    await fill({ 0: 'Fixture desk 1', 1: `http://127.0.0.1:${closedPort}` });
    await click('Check connection');
    await wait(`document.querySelector('${form} [role="alert"]')?.textContent ===
      'Polyscriptor could not be reached. Check that the server is running and try again.'`, 'the connection refusal');
    assert.ok(await js(`(() => {
      const save = [...document.querySelectorAll('${form} button')].find(button => button.textContent === 'Save connection');
      return save.disabled && document.querySelector('${form} [role="alert"]').getBoundingClientRect().top >=
        save.getBoundingClientRect().bottom;
    })()`));
    await fill({ 1: readyOrigin });
    await click('Check connection');
    await wait(`document.querySelector('${form} [role="status"]')?.textContent ===
      'Connected. 1 model is ready on this server.'`, 'the ready model notice');
    assert.ok(await js(`(() => {
      const buttons = [...document.querySelectorAll('${form} button')];
      const save = buttons.find(button => button.textContent === 'Save connection');
      const check = buttons.find(button => button.textContent === 'Check again');
      return !save.disabled && check && getComputedStyle(save).backgroundColor !== getComputedStyle(check).backgroundColor;
    })()`));
    await click('Save connection');
    await wait(`document.querySelector('${section} article small')?.textContent ===
      ${JSON.stringify(`Polyscriptor · ${readyOrigin} · asks before every send`)}`, 'the saved connection');
    return (await js("window.mediawellModels.polyscriptor('list')")).connections[0].models[0].ref;
  } finally {
    settings.destroy();
  }
}

async function compareReadings({ window, runtime, sharedShell, support, root }, questions, pdfReview, benchmark, externalEdit) {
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
  const js = async code => {
    try {
      return await window.webContents.executeJavaScript(code);
    } catch (error) {
      throw new Error(`Browser check failed (${code.replace(/\s+/g, ' ').slice(0, 160)}): ${error.message}`, { cause: error });
    }
  };
  const key = async (keyCode, modifiers = []) => {
    window.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    window.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
    await new Promise(resolve => setTimeout(resolve, 120));
  };
  const until = async (condition, description) => {
    const deadline = Date.now() + 25_000;
    do {
      if (await (typeof condition === 'function' ? condition() : js(condition))) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    const detail = await js('document.body.innerText.slice(-600)');
    const focus = await js(`({
      active: document.activeElement?.textContent?.trim().slice(0, 100),
      documentFocused: document.hasFocus(),
      overlays: [...document.querySelectorAll('svg.px-overlay g')].map(group => group.getAttribute('class')),
    })`);
    throw new Error(`Timed out waiting for ${description}. Focus: ${JSON.stringify(focus)}. ${detail}`);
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
  const readTextWords = async selector => {
    const content = await js(`(() => {
      const screen = document.querySelector(${JSON.stringify(selector)}).cloneNode(true);
      screen.querySelectorAll('.vf-places, .mx-fbar').forEach(node => node.remove());
      return screen.textContent;
    })()`);
    assert.doesNotMatch(content, /\b(candidate|proposal|proposed|reject(ed)?|triage)\b/i);
  };
  const taskCall = (verb, ...args) => js(`window.archiveDesktop.tasks[${JSON.stringify(verb)}](...${JSON.stringify([vaultId, ...args])})`);

  const openProcess = async () => {
    await window.loadURL(runtime.origin);
    await until(`(() => {
      const card = [...document.querySelectorAll('.vs-card')].find(card => card.querySelector('b')?.textContent === 'Reading fixture');
      if (card && !card.disabled) { card.click(); return true; }
      return false;
    })()`, 'opening the fixture vault');
    await click('Process and triage', '.vf-places');
  };
  await openProcess();
  const firstModel = await checkEngineSettings(window, sharedShell.host, origins[0]);
  const secondResponse = await runtime.request('/api/desktop/polyscriptor/save', {
    method: 'POST', body: { id: 'ps-' + '2'.repeat(32), label: 'Fixture desk 2', origin: origins[1] },
  });
  assert.equal(secondResponse.status, 200, 'The engine must verify the second fixture reader.');
  const models = [firstModel, (await secondResponse.json()).models[0].ref];
  const offered = async () => (await taskCall('models')).models.filter(model => model.source === 'polyscriptor');
  assert.deepEqual(await offered(), [], 'Local only hides both loopback servers.');
  await click('New task');
  await select('.pt-task-main select:has(option[value="read_text"])', 'read_text');
  await until(`[...document.querySelectorAll('.pt-task-needs select option')].some(option =>
    option.disabled && option.textContent.includes('not offered while this vault is Local only'))`, 'the withheld connections are listed');
  await until(`(() => {
    const toggle = [...document.querySelectorAll('label input[type=checkbox]')]
      .find(input => input.closest('label').textContent.trim() === 'Local only');
    if (!toggle || !toggle.checked || toggle.disabled) return false;
    toggle.click();
    return true;
  })()`, 'turning off Local only in the fixture vault');
  await until(`window.archiveDesktop.tasks.models(${JSON.stringify(vaultId)})
    .then(answer => answer.models.filter(model => model.source === 'polyscriptor').length === 2)`,
  'both readers offered after saving the policy');
  await click('Back to worklist', '.pt-task-main');
  if (pdfReview) {
    // Run scanned pages through the bridge with the worklist coverage held during Review.
    const { scanPdf } = require('./fixtures/pdf-fixtures.cjs');
    await fs.writeFile(path.join(originals, 'Tide notice.pdf'), scanPdf(pdfReview));
    const pdf = await taskCall('create', {
      name: 'Read the tide notice', model: models[0], instruction: 'Read the words on each page.',
      scope: { type: 'kind', kinds: ['pdf'] }, output: { kind: 'read_text' }, review: true, schedule: 'manual',
    });
    await openProcess();
    await click('Read the tide notice', '.pt-row');
    const pdfRun = await taskCall('run', pdf.id);
    assert.ok(pdfRun.runId, 'The PDF task starts through the bridge.');
    await until(`window.archiveDesktop.tasks.status(${JSON.stringify(vaultId)}, ${JSON.stringify(pdfRun.runId)})
      .then(run => {
        if (['finished', 'stopped', 'refused'].includes(run.state) && run.done !== ${pdfReview}) {
          throw new Error('The PDF fixture did not produce all its readings: ' + JSON.stringify(run));
        }
        return run.state === 'finished';
      })`, 'completed PDF readings');
    if (pdfReview > 20) {
      const firstPage = await taskCall('reviewItems', pdf.id);
      const pdfPath = firstPage.items[0].path;
      assert.ok(pdfPath.endsWith('/Tide notice.pdf'));
      const large = pdfReview === 42;
      let records;
      if (large || benchmark) {
        const totalRecords = benchmark || 1001;
        const newPending = benchmark ? 3000 - pdfReview : Number(externalEdit);
        const folder = pdfPath.split('/')[0];
        execFileSync(runtime.spec.executable, [...runtime.spec.prefix, '-B', '-c', `
from pathlib import Path
import sys
sys.path.insert(0, sys.argv[1])
from tests.fixtures.review_count import seed_records
seed_records(Path(sys.argv[2]), Path(sys.argv[3]), sys.argv[4], int(sys.argv[6]), int(sys.argv[7]), sys.argv[5])
`, repo, record, originals, folder, pdf.id, String(totalRecords - 1), String(newPending)], { env: runtime.spec.env });
        // Kept revisions also end in .md but are hidden from the canonical record walk.
        records = (await fs.readdir(path.join(record, folder)))
          .filter(name => !name.startsWith('.') && name.endsWith('.md')).length;
        assert.equal(records, totalRecords);
      }
      if (benchmark) {
        // Observe the renderer from the click to the changed view and its final count.
        const measure = (label, view, expected) => js(`new Promise((resolve, reject) => {
          const button = [...document.querySelectorAll('button')].find(
            action => !action.disabled && action.textContent.trim() === ${JSON.stringify(label)});
          if (!button) throw new Error('The benchmark action is unavailable.');
          let viewMs;
          const observer = new MutationObserver(() => {
            if (viewMs === undefined && (${view})) viewMs = performance.now() - start;
            if (viewMs === undefined) return;
            const caption = document.querySelector('.tq-subhead')?.textContent ?? '';
            const waitingTotal = caption.endsWith('Count unavailable') ? null
              : Number(caption.match(/([0-9,]+) readings? waits? for review$/)?.[1].replaceAll(',', ''));
            if (waitingTotal !== null && waitingTotal !== ${expected}) return;
            clearTimeout(timer);
            observer.disconnect();
            resolve({ viewMs, countMs: performance.now() - start, waitingTotal });
          });
          const timer = setTimeout(() => {
            observer.disconnect();
            reject(new Error('Timed out waiting for the benchmark view and its count.'));
          }, 65_000);
          observer.observe(document.body, { childList: true, subtree: true, characterData: true });
          const start = performance.now();
          button.click();
        })`);
        const first = await measure('Review results', "document.querySelector('.tq-list .tq-pick')", 3000);
        const afterDiscard = await measure('Discard this reading',
          "document.querySelector('[data-decision-status]')?.textContent.includes('Discarded.')", 2999);
        const pageTurn = await measure('Next page',
          "!document.querySelector('.tq-list .tq-pick')?.textContent.endsWith('page 1') && document.querySelector('.tq-list .tq-pick')",
          2999);
        return { records, first, afterDiscard, pageTurn };
      }
      const control = runtime.browseControl;
      let releaseCoverage, pageHeld, countHeld, releaseCount, countReads = 0;
      const held = new Promise(resolve => { releaseCoverage = resolve; });
      runtime.browseControl = function (route, payload, options) {
        if (route === 'task' && payload.verb === 'coverage') {
          return held.then(() => control.call(this, route, payload, options));
        }
        if (route === 'task' && payload.verb === 'reviewItems' && payload.args.offset && pageHeld) {
          return pageHeld.then(() => control.call(this, route, payload, options));
        }
        if (route === 'task' && payload.verb === 'reviewCount') {
          countReads++;
          if (countHeld) return countHeld.then(() => control.call(this, route, payload, options));
        }
        return control.call(this, route, payload, options);
      };
      const header = () => js("document.querySelector('.tq-subhead')?.textContent");
      const headingFor = total => `Read the tide notice · ${total} readings wait for review`;
      const firstCount = headingFor(pdfReview + Number(externalEdit));
      const waitForCount = () => until(async () => await header() === firstCount, firstCount);
      const holdCount = () => { countHeld = new Promise(resolve => { releaseCount = resolve; }); };
      const finishCount = () => { releaseCount?.(); countHeld = null; };
      try {
        if (large) holdCount();
        await click('Review results', '.pt-task');
        await until(`document.querySelectorAll('.tq-list .tq-pick').length === 20`, 'the first Review page');
        if (large) {
          await until(async () => (await header())?.endsWith('Review count updating…'), 'the page opens before the total');
          finishCount();
        }
        await waitForCount();
        if (externalEdit) {
          const changed = path.join(record, pdfPath.split('/')[0], 'Z-review-000000.png.md');
          const before = await fs.readFile(changed, 'utf8');
          assert.match(before, /state: pending/);
          await fs.writeFile(changed, before.replace('state: pending', 'state: rejected'));
          await click('Back to worklist', '.tq');
          await click('Read the tide notice', '.pt-row');
          await click('Review results', '.pt-task');
          await until(async () => await header() === headingFor(pdfReview), 'the total after editing a record outside Review');
          assert.equal(countReads, 2);
          return { records, beforeEdit: pdfReview + 1, afterEdit: pdfReview };
        }
        const initialReads = countReads;
        let releasePage;
        pageHeld = new Promise(resolve => { releasePage = resolve; });
        try {
          await click('Next page', '.tq-queue');
          await until(`document.querySelector('.tq-subhead')?.textContent.endsWith('Review count updating…')`,
            'the updating count while the second page is held');
        } finally {
          releasePage();
          pageHeld = null;
        }
        await until(`document.querySelectorAll('.tq-list .tq-pick').length === ${large ? 20 : 2} &&
          document.querySelector('.tq-list .tq-pick').textContent.endsWith('page 21')`, 'the second Review page');
        await waitForCount();
        await click('Previous page', '.tq-queue');
        await until(`document.querySelector('.tq-list .tq-pick')?.textContent.endsWith('page 1')`, 'the previous Review page');
        await waitForCount();
        assert.equal(countReads, initialReads, 'Turning Review pages reuses the count.');
        if (large) {
          holdCount();
        } else {
          await click('Next page', '.tq-queue');
          await until(`document.querySelector('.tq-list .tq-pick')?.textContent.endsWith('page 21')`, 'page 21 again');
        }
        await click('Discard this reading', '.tq');
        if (large) {
          await until(`document.querySelector('[data-decision-status]')?.textContent.includes(
            'More pages are available to check.')`, 'the decision status when the fresh count is held');
          finishCount();
        }
        await until(async () => await header() === `Read the tide notice · ${pdfReview - 1} readings wait for review`,
          'the new total after discarding');
        assert.equal((await taskCall('itemRecord', pdfPath, large ? 1 : 21)).accepted.length, 0);
        assert.equal(questions.at(-1).message, `Send ${pdfReview} pages to Fixture desk 1?`);
        return { ...(large ? { records } : {}), pdfPagesInReview: pdfReview, nextPage: pdfReview, afterDiscard: pdfReview - 1 };
      } finally {
        runtime.browseControl = control;
        finishCount();
        releaseCoverage();
      }
    }
    await js(`void (window.firstPdfQueueHeader = new Promise(resolve => {
      const observer = new MutationObserver(() => {
        if (document.querySelectorAll('.tq-list .tq-pick').length !== 2) return;
        observer.disconnect();
        resolve(document.querySelector('.tq-subhead')?.textContent);
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }))`);
    await click('Review results', '.pt-task');
    await until(`document.querySelectorAll('.tq-list .tq-pick').length === 2`, 'both PDF pages in Review');
    assert.equal(await js('window.firstPdfQueueHeader'), 'Read the tide notice · 2 readings wait for review');
    assert.equal(questions.at(-1).message, 'Send 2 pages to Fixture desk 1?');
    await click('Accept this reading', '.tq');
    await until(`document.querySelector('.tq-subhead')?.textContent === 'Read the tide notice · 1 reading waits for review'`,
      'one remaining PDF reading after accepting the first');
    return { pdfPagesInReview: 2 };
  }
  await until(`[...document.querySelectorAll('.pt-row .pt-name')].some(name => name.textContent === 'Read text on pictures and scanned pages') &&
    ![...document.querySelectorAll('.pt-row .pt-name')].some(name => name.textContent === 'Read scanned text')`, 'the Read text worklist row');
  await click('Set up Read text', '[data-outcome="starter:scans"]');
  await until(`document.querySelector('.pt-task-main')?.textContent.includes('Output: Read text') &&
    !!document.querySelector('.pt-task-needs select')`, 'the Read text starter form');
  await click('Back to worklist');
  await click('New task');
  await select('.pt-task-main select:has(option[value="read_text"])', 'read_text');
  await until(`!document.querySelector('[data-requirement]') &&
    document.querySelector('.pt-task').textContent.includes('Choose a model to try a sample or save the task.') &&
    document.querySelector('.pt-task-needs button.pri')?.disabled`, 'choose a model with no setup warning');
  await select('.pt-task-needs label:first-of-type select', models[0].id.split('/')[0]);
  await select('.pt-task-needs label:last-of-type select', `${models[0].source}:${models[0].id}`);
  await until(`document.querySelector('.pt-task-needs button.pri')?.textContent === 'Run on 2 pictures'`,
    'the run button names the picture scope');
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
  const b = '[aria-labelledby="sample-candidate-B"]';
  const failureMarker = path.join(root, 'reader-b-fails');
  const uploads = async model => (await fs.readFile(path.join(root, 'fake-http.log'), 'utf8')).trim().split('\n')
    .map(line => JSON.parse(line)).filter(([reader, method, route]) =>
      reader === model && method === 'POST' && route === '/api/image/upload').length;
  const firstUploadCount = await uploads('reader-a');
  await click('Read with this model', b);
  await until(`document.querySelector(${JSON.stringify(b)})?.textContent.includes('Not sent. You said no to sending this page to Fixture desk 2.')`, 'declined Reading B');
  assert.equal(await uploads('reader-b'), 0);
  await fs.writeFile(failureMarker, 'fail');
  await click('Ask again', b);
  await until(`[...document.querySelectorAll(${JSON.stringify(b + ' button')})].some(button => !button.disabled && button.textContent === 'Try again')`, 'failed Reading B');
  assert.equal(await uploads('reader-b'), 1);
  await fs.rename(failureMarker, path.join(root, 'reader-b-failed'));
  await click('Try again', b);
  await until(`document.querySelector(${JSON.stringify(b)})?.textContent.includes('Cobalt harbour')`, 'the second reading');
  assert.equal(await uploads('reader-a'), firstUploadCount, 'Retrying leaves Reading A and its upload untouched.');
  assert.equal(await uploads('reader-b'), 2);
  assert.equal(rasterCount(), 1, 'Both sides and their retries share one prepared page.');
  assert.ok(await js(`document.querySelector('[aria-labelledby="sample-candidate-A"]')?.textContent.includes('Amber lighthouse')`));
  const [task] = await taskCall('list');
  assert.equal(task.output.kind, 'read_text');
  assert.deepEqual((await taskCall('reviewItems', task.id)).items, []);
  assert.ok(await js(`!document.querySelector('.pt-recognition-controls')`), 'With both offered models read, Reading B offers no empty list.');
  await click('Use this model for the task', '[aria-labelledby="sample-candidate-B"]');
  assert.ok(await js(`document.querySelector('.pt-recognition-footer')?.textContent.includes('This task will use Reader B.') &&
    document.querySelector(${JSON.stringify(b + ' button[aria-pressed="true"]')}) !== null`), 'Choosing Reading B shows at once.');
  await until(`document.querySelector('.pt-recognition-footer button.pri')?.disabled === false`, 'Run enabled for Reading B');
  await until(`document.querySelector('.pt-recognition-footer')?.textContent.includes('Run on this page sends this page to Fixture desk 2 again and reads it afresh. You are asked before it is sent.')`, 'the footer says the page is sent again');
  assert.deepEqual((await taskCall('get', task.id)).model, models[0], 'Selecting B stays in the draft.');
  assert.deepEqual((await taskCall('reviewItems', task.id)).items, []);

  await readTextWords('.pt-recognition-sample');
  await key('P', ['meta', 'shift']);
  await until(`!!document.querySelector('[aria-label="Find a command"]')`, 'command palette');
  await js(`(() => {
    const input = document.querySelector('[aria-label="Find a command"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Run on this page');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await until(`[...document.querySelectorAll('.command-row button')].some(button => button.textContent === 'Run on this page')`, 'the page command');
  const asked = questions.length;
  await key('Enter');
  await until(`document.querySelector('.pt-running h2')?.textContent === 'Finished: 1 page read'`, 'finished heading');
  assert.equal(questions.length, asked + 1, 'Run on this page asks before the second send.');
  assert.ok(questions.at(-1).detail.includes('This page was sent to Fixture desk 2 previously, for the sample. The run reads it afresh, so it is sent again.'));
  assert.equal(questions.at(-1).buttons[1], 'Send one page');
  assert.equal(await uploads('reader-b'), 3, 'The page run sends the page to Reading B exactly once more.');
  await until(`document.querySelector('.pt-running aside .vs-btn.pri')?.textContent === 'Review 1 reading'`, 'Review as the primary action');
  assert.ok(await js(`!document.querySelector('.pt-running').textContent.includes('Work in progress')`));
  await click('Review 1 reading', '.pt-running aside');
  await until(`document.querySelector('[aria-label="Review results"]')?.textContent.includes('Cobalt harbour')`, 'B in Review');
  await until(`(() => {
    const image = document.querySelector('[aria-label="Review results"] img')?.getBoundingClientRect();
    const reading = document.querySelector('.tq-proposal')?.getBoundingClientRect();
    return image?.width >= 480 && reading?.left > image.right;
  })()`, 'the full-width original beside the reading');
  const topBars = await js(`(() => {
    const heading = document.querySelector('[aria-label="Review results"] h2').getBoundingClientRect();
    const bars = [...document.querySelectorAll('.mw-top, .aw-bar, .mx-fbar, .vf-places')]
      .filter(bar => bar.getClientRects().length && bar.getBoundingClientRect().bottom <= heading.top);
    return bars.filter(bar => !bars.some(other => other !== bar && other.contains(bar))).map(bar => bar.className);
  })()`);
  assert.deepEqual(topBars, ['aw-bar', 'mx-fbar'], 'Only the two existing bars sit above Review results.');
  await readTextWords('[aria-label="Review results"]');
  await until(`[...document.querySelectorAll('.tq-list .tq-tag')].some(tag => tag.textContent === 'Waits for review')`, 'the reading waiting state');
  await until(`document.querySelector('.tq-subhead')?.textContent.endsWith(' · 1 reading waits for review')`, 'the header counting the waiting reading');
  const pending = (await taskCall('reviewItems', task.id)).items;
  assert.deepEqual(pending.map(item => item.path), [picture], 'Only the sampled picture reached Review.');
  assert.deepEqual((await taskCall('itemRecord', picture)).accepted, []);
  await click('Accept this reading');
  await until(`document.querySelector('[aria-label="Review results"] [data-decision-status]')
    ?.textContent.includes('Accepted. This reading is now in the record of sample.png')`, 'the saved outcome in Review');
  const [accepted] = (await taskCall('itemRecord', picture)).accepted.filter(entry => entry.field === 'read_text');
  assert.equal(accepted?.text, 'Cobalt harbour\nPaper boat');
  assert.equal(await js(`document.querySelector('[aria-label="Review results"] .tq-accepted h4')?.textContent`), 'In the record now');
  assert.equal(await js(`document.querySelector('[aria-label="Review results"] .tq-accepted p')?.textContent`), accepted.text,
    'In the record now shows the saved reading after the queue refreshes.');
  assert.deepEqual((await taskCall('reviewItems', task.id)).items, []);
  await click('Open sample.png in Files', '.tq-current');
  await until(`document.querySelector('.sr .rp-facts')?.textContent.includes('Reader B')`, 'provenance in Files');
  assert.deepEqual(await js(`[...document.querySelectorAll('.sr .rp-facts:first-child dt')].map(node => node.textContent)`),
    ['Model', 'Connection', 'Where it ran', 'Read on', 'Accepted on']);
  assert.ok(await js(`!document.querySelector('.sr .rp-earlier')`), 'A first reading has no earlier readings.');
  assert.doesNotMatch(await js(`document.querySelector('.sr .sr-entry').innerText`), /[0-9a-f]{16,}/i);
  window.webContents.focus();
  await js(`document.querySelector('.sr .rp-more summary').focus()`);
  await key('Tab');
  await until(`document.activeElement.textContent === 'Show lines'`, 'Tab reaches Show lines');
  await click('Show lines', '.sr');
  await until(`document.querySelectorAll('svg.px-overlay polygon, svg.px-overlay polyline').length === 2`, 'two line positions on the original');
  await js(`document.querySelector('.sr .px-review button[aria-pressed="true"]').focus()`);
  await key('Tab');
  await until(`document.activeElement.textContent.includes('Cobalt harbour') &&
    !!document.querySelector('svg.px-overlay g:first-child.focused')`, 'Tab reaches and highlights the first line');
  await key('Tab');
  await until(`document.activeElement.textContent.includes('Paper boat') &&
    !!document.querySelector('svg.px-overlay g:nth-child(2).focused')`, 'Tab reaches and highlights the second line');
  await openProcess();
  await until(`!!document.querySelector('.pt-list[aria-label="Work on this archive"] [data-last-work]') &&
    !document.querySelector('.pt-complete')`, 'a one-page run returns to the worklist after its receipt loads');
  const second = await taskCall('create', {
    name: 'Try the other reader', model: models[0], instruction: task.instruction,
    scope: { type: 'item', path: picture }, output: { kind: 'read_text' }, review: true, schedule: 'manual',
  });
  const anotherRun = await taskCall('run', second.id);
  assert.ok(anotherRun.runId, 'The fixture task starts through the normal permission path.');
  await until(`window.archiveDesktop.tasks.reviewItems(${JSON.stringify(vaultId)}, ${JSON.stringify(second.id)})
    .then(page => page.items.some(item => item.path === ${JSON.stringify(picture)}))`, 'the replacement reading');
  await openProcess();
  if (await js(`!!document.querySelector('.pt-complete')`)) await click('Back to worklist', '.pt-complete');
  await click('Review 1 reading', '.pt-row');
  await until(`document.querySelector('[aria-label="Review results"] .tq-proposal')?.textContent.includes('Amber lighthouse')`, 'the other reader in Review');
  assert.ok(await js(`[...document.querySelectorAll('.tq-decide button')].some(button => button.textContent === 'Replace the accepted reading with this one')`));
  await click('Keep the accepted reading, discard this one');
  await until(`document.querySelector('.tq-current [role="status"]')?.textContent.includes('Discarded. The record of sample.png stays as it was.')`, 'the discard outcome');
  assert.ok((await taskCall('itemRecord', picture)).accepted.some(entry => entry.text === 'Cobalt harbour\nPaper boat'));
  // A second accepted reading replaces the first, which stays readable under Earlier readings with its dates.
  const third = await taskCall('create', {
    name: 'Read it once more', model: models[0], instruction: task.instruction,
    scope: { type: 'item', path: picture }, output: { kind: 'read_text' }, review: true, schedule: 'manual',
  });
  assert.ok((await taskCall('run', third.id)).runId);
  await until(`window.archiveDesktop.tasks.reviewItems(${JSON.stringify(vaultId)}, ${JSON.stringify(third.id)})
    .then(page => page.items.some(item => item.path === ${JSON.stringify(picture)}))`, 'the reading that replaces the accepted one');
  await openProcess();
  if (await js(`!!document.querySelector('.pt-complete')`)) await click('Back to worklist', '.pt-complete');
  await click('Review 1 reading', '.pt-row');
  await until(`document.querySelector('[aria-label="Review results"] .tq-proposal')?.textContent.includes('Amber lighthouse')`, 'the replacing reading in Review');
  await click('Replace the accepted reading with this one');
  await until(`window.archiveDesktop.tasks.itemRecord(${JSON.stringify(vaultId)}, ${JSON.stringify(picture)})
    .then(record => record.accepted.some(entry => entry.text.startsWith('Amber lighthouse') && entry.earlier?.length === 1))`, 'the replaced reading kept as earlier');
  await click('Open sample.png in Files', '.tq-current');
  await until(`document.querySelector('.sr .rp-earlier > summary')?.textContent === 'Earlier readings (1)'`, 'Earlier readings in Files');
  await js(`document.querySelector('.sr .rp-earlier').open = true`);
  const row = await js(`[...document.querySelectorAll('.sr .rp-earlier-row summary')].map(node => [node.querySelector('b').textContent, node.querySelector('span').textContent])`);
  assert.equal(row.length, 1);
  assert.match(row[0][0], /^Accepted \d{1,2} \w{3} \d{4} · replaced \d{1,2} \w{3} \d{4}$/);
  assert.equal(row[0][1], 'Reader B · Fixture desk 2');
  await js(`document.querySelector('.sr .rp-earlier-row').open = true`);
  await until(`document.querySelector('.sr .rp-earlier-row[open] .rp-earlier-text')?.textContent === 'Cobalt harbour\\nPaper boat'`, 'the earlier text');
  assert.ok(await js(`[...document.querySelectorAll('.sr .rp-facts:first-child dt')].some(node => node.textContent === 'Accepted on')`));
  await openProcess();     // back to the place whose top holds the Local only switch
  assert.deepEqual(await fs.readFile(path.join(originals, 'sample.png')), photo);
  assert.deepEqual(questions.map(question => question.message), [
    'Turn off Local only for Reading fixture?',
    ...[1, 1, 2, 2, 2, 2, 1, 1].map(desk => `Send sample.png to Fixture desk ${desk}?`),
  ]);
  assert.ok(questions.slice(1).every(question => question.detail.includes('This address is on this Mac. MultiWell cannot see what the server does with the page, so it asks as it does for any other server.')));
  assert.deepEqual(questions.slice(1).map(question => question.detail.includes('previously, for the sample')), [false, false, false, false, false, true, false, false]);
  await until(`(() => {
    const toggle = [...document.querySelectorAll('label input[type=checkbox]')]
      .find(input => input.closest('label').textContent.trim() === 'Local only');
    if (!toggle || toggle.checked || toggle.disabled) return false;
    toggle.click();
    return true;
  })()`, 'turning Local only back on');
  await until(`window.archiveDesktop.tasks.models(${JSON.stringify(vaultId)})
    .then(answer => answer.withheld?.length === 2)`, 'withheld offers after enabling Local only');
  await openProcess();
  await until(`[...document.querySelectorAll('.pt-row')].some(row => row.textContent.includes('Reader B · Fixture desk 2 · leaves this Mac · not offered while this vault is Local only') &&
    !row.textContent.includes('ps-'))`, 'worklist names the saved model');
  return { readings: 3, queued: 1, acceptedThroughReview: 2 };
}

module.exports = { compare };
