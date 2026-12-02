'use strict';

// Installed before the Vault fixture runs. Observe the real PDF.js worker's
// handshake and document replies without holding or replacing any messages.
function installVaultPdfWorkerTrace() {
  const recent = [];
  const totals = { started: 0, ready: 0, opened: 0, readerReady: 0, readerOpened: 0, errors: 0 };
  const section = () => document.getElementById('result')?.dataset.section;
  const record = (worker, event, detail) => {
    recent.push({ worker, event, detail, section: section(), atMs: Math.round(performance.now()) });
    if (recent.length > 12) recent.shift();
  };
  window.__vaultPdfWorkerTrace = () => ({ ...totals, recent: [...recent] });
  window.Worker = new Proxy(window.Worker, {
    construct(Worker, args, newTarget) {
      const port = Reflect.construct(Worker, args, newTarget);
      const url = String(args[0]);
      // On file: pages PDF.js wraps its reader worker in a module blob. The
      // cover previews construct their worker from the asset directly.
      const reader = url.startsWith('blob:') && args[1]?.type === 'module';
      if (!reader && !url.includes('/pdfjs/pdf.worker.min.mjs')) return port;
      const worker = ++totals.started;
      record(worker, 'started', reader ? 'reader wrapper' : 'worker asset');
      port.addEventListener('message', ({ data }) => {
        if (data?.action === 'ready' && data.sourceName === 'worker' && data.targetName === 'main') {
          totals.ready++;
          if (reader) totals.readerReady++;
          record(worker, 'ready');
        } else if (data?.action === 'GetDoc' && data.data?.pdfInfo) {
          totals.opened++;
          if (reader) totals.readerOpened++;
          record(worker, 'opened', data.data.pdfInfo.numPages);
        }
      });
      port.addEventListener('error', event => {
        totals.errors++;
        record(worker, 'error', event.message);
      });
      return port;
    },
  });
}

module.exports = { installVaultPdfWorkerTrace };
