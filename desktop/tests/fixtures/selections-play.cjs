'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

async function play({ js, click, wait, shot, cli, start, restartWindowAndEngine, runtime, vault, folder, files, input }) {
  const anchor = (name, place) => ({ path: `${vault.folders[0].folderId}/${name}`, ...(place ? { place } : {}) });
  const draft = { type: 'selection', name: 'Harbour study', items: [
    anchor('Harbour.png'), anchor('Interview.wav', { start: 1, end: 1.8 }),
    anchor('Report.pdf', { page: 1, figure: 2 }), anchor('Interview.wav', { start: 5, end: 5.8 }),
  ] };
  const saved = await js(`window.archiveDesktop.tasks.saveOrganisation(${JSON.stringify(vault.vaultId)}, ${JSON.stringify(draft)}, null)`);
  await start();
  const open = async () => {
    await js(`document.querySelector('[aria-label="Folder menu"]').click()`);
    await click('[aria-label=Selections] button', 'Harbour study');
    await wait(`document.querySelector('[data-part="name"]')?.textContent.includes('Harbour study')`, 'reopened Selection');
  };
  await open();
  await wait(`document.querySelectorAll('[data-anchor-state=available]').length === 4`, 'four checked originals');
  await shot('selection-available');
  await js(`document.querySelectorAll('.se-grip')[3].dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp',bubbles:true}))`);
  await wait(`document.querySelectorAll('.se-row .se-row-words b')[2]?.textContent.includes('00:05') &&
    document.querySelectorAll('.se-grip')[2]?.draggable`, 'first reorder saved');
  await js(`document.querySelectorAll('.se-grip')[2].dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp',bubbles:true}))`);
  await wait(`document.querySelectorAll('.se-row .se-row-words b')[1]?.textContent.includes('00:05')`, 'recording moved ahead of other moment');
  const reordered = JSON.parse((await cli(vault.vaultId)).stdout).entries[0];
  assert.equal(reordered.id, saved.entry.id);
  assert.deepEqual(reordered.items.map(item => item.place), [undefined, { start: 5, end: 5.8 }, { start: 1, end: 1.8 }, { page: 1, figure: 2 }]);

  await restartWindowAndEngine();
  await start();
  await open();
  assert.deepEqual(JSON.parse((await cli(vault.vaultId)).stdout).entries[0], reordered);
  await click('[data-part=play]', 'Play all');
  await wait(`document.querySelector('.se-caption')?.textContent.includes('00:05') && !!document.querySelector('.se-transport [aria-label=Pause]')`, 'late moment plays first');
  await shot('selection-playing');
  await wait(`document.querySelector('.se-caption')?.textContent.includes('00:01') && !!document.querySelector('.se-transport [aria-label=Pause]')`, 'early moment plays next');

  await click('.se-pick', 'Figure 2');
  await click('[data-part=actions] button', 'Open original');
  await wait(`document.querySelector('.do-cap')?.textContent.includes('page 1 of 3') && document.querySelector('.do-figure[aria-current=true]')?.textContent.includes('Figure 2')`, 'opens at saved figure');
  await shot('selection-open-original');
  await click('button', 'Back to Harbour research');

  await fs.rename(path.join(folder, 'Harbour.png'), path.join(folder, 'Moved Harbour.png'));
  const copies = path.join(folder, 'Copies');
  await fs.mkdir(copies);
  await fs.writeFile(path.join(copies, 'Harbour.png'), Buffer.concat([files['Harbour.png'], Buffer.of(1)]));
  await runtime.switchProject(runtime.project);
  await start(4);
  await open();
  await wait(`document.querySelector('.se-row.gone')?.textContent.includes('Harbour.png')`, 'missing ref stays');
  assert.equal(await js(`document.querySelectorAll('.se-row').length`), 4);
  await shot('selection-missing');
  await click('.se-row.gone button', 'Find the file…');
  await wait(`!!document.querySelector('[role=dialog][aria-label="Find the file"]')`, 'explicit repair chooser');
  await shot('selection-find-file');
  await input('[aria-label="Find the file"] input', 'Copies/Harbour.png');
  await click('.se-candidates button', 'Copies / Harbour.png');
  await wait(`document.querySelector('.se-error')?.textContent.includes('changed')`, 'same basename and different bytes rejected');
  await input('[aria-label="Find the file"] input', 'Moved Harbour.png');
  await click('.se-candidates button', 'Moved Harbour.png');
  await wait(`document.querySelectorAll('[data-anchor-state=available]').length === 4`, 'explicit digest-matched repair succeeds');
  for (const [name, bytes] of Object.entries(files)) {
    const current = name === 'Harbour.png' ? 'Moved Harbour.png' : name;
    assert.deepEqual(await fs.readFile(path.join(folder, current)), bytes);
  }
  console.log('SELECTIONS_PLAY_OK', JSON.stringify({ anchors: reordered.items.length, screenshots: 5, order: [5, 1], windowRestart: true, engineRestart: true }));
}

module.exports = { play };
