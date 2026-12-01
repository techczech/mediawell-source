'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

async function compare({ js, click, wait, shot, start, vault, folder, files, input, pause, hold }) {
  const anchor = (name, place) => ({ path: `${vault.folders[0].folderId}/${name}`, place });
  const draft = { type: 'selection', name: 'Harbour comparison', items: [
    anchor('Report.pdf', { page: 1, figure: 2 }), anchor('Interview.wav', { start: 5, end: 12 }),
    anchor('Report.pdf', { page: 2 }), anchor('Radio.wav', { start: 6, end: 10 }),
  ] };
  await js(`window.archiveDesktop.tasks.saveOrganisation(${JSON.stringify(vault.vaultId)}, ${JSON.stringify(draft)}, null)`);
  await start();
  await js(`document.querySelector('[aria-label="Folder menu"]').click()`);
  await click('[aria-label=Selections] button', 'Harbour comparison');
  await click('[data-part=compare]', 'Compare');
  const figure = '[aria-label="Comparison A"] [data-part="selection-figure"] img';
  const position = '[aria-label="Comparison B"] input[aria-label="Playback position"]';
  const clock = '[aria-label="Comparison B"] .se-transport span';
  await wait(`document.querySelector('${figure}')?.naturalWidth > 0`, 'figure in A');
  await wait(`Number(document.querySelector('${position}')?.value) === 5`, 'saved moment in B');
  assert.equal(await js(`document.querySelector('${figure}').alt`), 'Figure 2, page 1');
  await shot('compare-figure-moment');

  await input(position, '8');
  await wait(`document.querySelector('${clock}')?.textContent.startsWith('00:08 /')`, 'B sought independently');
  const released = hold();
  await click('[aria-label="Choose source for A"]', 'A');
  await click('.se-pick', 'page 2');
  for (let tries = 0; tries < 100 && !released(); tries++) await pause(20);
  assert.equal(typeof released(), 'function', 'A is reading the new page through the checked route');
  assert.equal(await js(`Number(document.querySelector('${position}')?.value)`), 8);
  await click('[aria-label="Choose source for B"]', 'B');
  await click('.se-pick', 'Radio.wav');
  await wait(`Number(document.querySelector('${position}')?.value) === 6`, 'B switched its source while A loaded');
  await fs.rename(path.join(folder, 'Report.pdf'), path.join(folder, 'Moved Report.pdf'));
  released()();
  await wait(`document.querySelector('[aria-label="Comparison A"] [role=status]')?.textContent.includes('This file has moved.')`, 'A says the file moved');
  await wait(`document.querySelectorAll('.se-row.gone').length === 2`, 'both references to the missing PDF stay in the list');
  assert.equal(await js(`Number(document.querySelector('${position}')?.value)`), 6);
  await input(position, '9');
  await wait(`document.querySelector('${clock}')?.textContent.startsWith('00:09 /')`, 'B can still seek');
  await shot('compare-missing-source');
  for (const [name, bytes] of Object.entries(files)) {
    const current = name === 'Report.pdf' ? 'Moved Report.pdf' : name;
    assert.deepEqual(await fs.readFile(path.join(folder, current)), bytes);
  }
  console.log('SELECTIONS_COMPARE_OK', JSON.stringify({ panes: 2, screenshots: 2, retainedSeconds: 6, seekAfterLoss: 9 }));
}

module.exports = { compare };
