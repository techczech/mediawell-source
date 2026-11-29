'use strict';
const assert = require('node:assert/strict');

// Installed before the reader starts. Hold genuine PDF.js replies at the worker
// boundary so the fixture still uses real PDFs, checked reads and PDF.js rendering.
function installFigureStall() {
  let trial;
  let previewOpens = 0, livePreviews = 0;
  const opens = new WeakMap(), previews = new WeakSet();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  // Shorten the preview's timeout only for trials where no reply will arrive.
  AbortSignal.timeout = ms => timeout(trial?.shortenDeadline ? Math.min(ms, 3_000) : ms);
  window.figureStall = {
    previewWorkers() { return { opens: previewOpens, live: livePreviews }; },
    arm(action, stallShutdown, shortenDeadline) { trial = { action, stallShutdown, shortenDeadline, replies: [], terminated: false }; },
    held() { return trial.replies.length; },
    terminated() { return trial.terminated; },
    release() {
      const { worker, replies } = trial;
      trial = null;
      for (const data of replies) worker.dispatchEvent(new MessageEvent('message', { data }));
      return replies.length;
    },
  };
  window.Worker = class extends Worker {
    constructor(...args) {
      super(...args);
      // Listen before PDF.js registers its own handler.
      this.addEventListener('message', event => {
        const { stream, streamId, targetName } = event.data;
        if (trial?.worker !== this || !trial.request || streamId !== trial.request.streamId ||
            targetName !== trial.request.sourceName || (stream !== 4 && stream !== 3 && stream !== 2)) return;
        // Keep the data, end and cancellation replies in their original order for replay.
        trial.replies.push(event.data);
        event.stopImmediatePropagation();
      });
    }
    postMessage(message, ...args) {
      if (message.action === 'GetDocRequest') {
        opens.set(this, (opens.get(this) ?? 0) + 1);
        if (previews.has(this)) previewOpens++;
      }
      // PDF.js sets 0x40 for the panel's annotation-disabled draw.
      if (message.action === 'GetOperatorList' && (message.data.intent & 0x40)) {
        if (!previews.has(this)) {
          previews.add(this);
          previewOpens += opens.get(this) ?? 0;
          livePreviews++;
        }
        if (trial && !trial.worker) trial.worker = this;
      }
      if (trial?.worker === this) {
        if (message.action === 'Terminate' && trial.stallShutdown) return;
        if (message.action === trial.action && !trial.request) trial.request = message;
      }
      return super.postMessage(message, ...args);
    }
    terminate() {
      if (previews.delete(this)) livePreviews--;
      if (trial?.worker === this) trial.terminated = true;
      return super.terminate();
    }
  };
}

async function checkFigureStalls({ page, evaluate, until }, { panel, toggle, next, previous, figures }) {
  const failed = "document.querySelector('.do-failed')";
  const unavailable = `${panel}?.textContent.includes('Figures could not be read on this page.')`;
  const start = async (action, { stallShutdown = false, shortenDeadline = false } = {}) => {
    await evaluate(`window.figureStall.arm(${JSON.stringify(action)}, ${stallShutdown}, ${shortenDeadline})`);
    await toggle();
    await until('window.figureStall.held() > 0', `${action} reply held`);
    assert.match(await evaluate(`${panel}.textContent`), /Finding figures/);
  };
  const verifyStopped = async () => {
    await until('window.figureStall.terminated()', 'the stalled preview worker stopped', 4_000);
    assert.ok(await evaluate('window.figureStall.release()') > 0, 'a delayed worker reply was delivered after cancellation');
  };
  const selectWords = async phrase => {
    const box = await until(`(() => {
      const span = [...document.querySelectorAll('.do-words .textLayer span')].find(span => span.textContent.includes(${JSON.stringify(phrase)}));
      if (!span) return null;
      span.scrollIntoView({ block: 'center' });
      const { left, right, top, height } = span.getBoundingClientRect();
      return { left: left + 1, right: right - 1, y: top + height / 2 };
    })()`, `the text layer for ${phrase}`);
    await page('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.left, y: box.y, button: 'left', buttons: 1, clickCount: 1 });
    await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.right, y: box.y, button: 'left', buttons: 1 });
    await page('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.right, y: box.y, button: 'left', clickCount: 1 });
    assert.ok((await evaluate('window.getSelection().toString()')).includes(phrase), `can select ${phrase}`);
  };

  await start('GetOperatorList');
  await new Promise(resolve => setTimeout(resolve, 12_000));
  assert.match(await evaluate(`${panel}.querySelector('[role=status]').textContent`), /Finding figures/,
    'a healthy figure preview is still working after a 12-second wait');
  assert.ok(await evaluate('window.figureStall.release()') > 0, 'the slow draw received its held replies');
  const slowCards = await figures(2);
  assert.match(slowCards[0][0], /The red boat at the harbour.*Figures.pdf, page 1/s);
  assert.match(slowCards[1][0], /The blue shed beside the pier.*Figures.pdf, page 1/s);
  await toggle();

  for (const action of ['GetOperatorList', 'GetTextContent']) {
    await start(action, { shortenDeadline: true });
    await until(`!!${failed} || ${unavailable}`, `the ${action} stall reaches a visible outcome`);
    assert.equal(await evaluate(`${failed}?.textContent || null`), null, `the ${action} stall keeps the PDF open`);
    assert.equal(await evaluate(`${panel}.querySelectorAll('img').length`), 0);
    await verifyStopped();
    await selectWords('red boat at the harbour');
    await next();
    await selectWords('Exhibition essay');
    await until(`${panel}?.textContent.includes('No figures on this page.')`, 'the panel follows the next page');
    await toggle();
    await previous();
  }

  // Even a worker that cannot answer the shutdown request must stop on panel close.
  await start('GetOperatorList', { stallShutdown: true });
  await toggle();
  await verifyStopped();
  assert.equal(await evaluate(`${panel} === null`), true, 'the panel stays closed after a late reply');

  await start('GetTextContent');
  await evaluate(`for (const page of [2, 3]) document.querySelector('[aria-label="Page ' + page + '"]').click()`);
  assert.match((await figures(1))[0][0], /Figures.pdf, page 3/);
  await verifyStopped();
  assert.match((await figures(1))[0][0], /Figures.pdf, page 3/);
  await toggle();
  await evaluate(`document.querySelector('[aria-label="Page 1"]').click()`);
}

module.exports = { installFigureStall, checkFigureStalls };
