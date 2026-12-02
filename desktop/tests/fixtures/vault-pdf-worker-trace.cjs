'use strict';

// Installed before the Vault fixture runs. Observe the real PDF.js worker's
// handshake and document replies without holding or replacing any messages.
function installVaultPdfWorkerTrace() {
  const recent = [];
  const totals = { started: 0, ready: 0, opened: 0, errors: 0 };
  const section = () => document.getElementById('result')?.dataset.section;
  const record = (worker, event, detail) => {
    recent.push({ worker, event, detail, section: section(), atMs: Math.round(performance.now()) });
    if (recent.length > 12) recent.shift();
  };
  window.__vaultPdfWorkerTrace = () => ({ ...totals, recent: [...recent] });
  window.Worker = new Proxy(window.Worker, {
    construct(Worker, args, newTarget) {
      const port = Reflect.construct(Worker, args, newTarget);
      if (!String(args[0]).includes('/pdfjs/pdf.worker.min.mjs')) return port;
      const worker = ++totals.started;
      record(worker, 'started');
      port.addEventListener('message', ({ data }) => {
        if (data?.action === 'ready') {
          totals.ready++;
          record(worker, 'ready');
        } else if (data?.action === 'GetDoc') {
          totals.opened++;
          record(worker, 'opened', data.data?.pdfInfo?.numPages);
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
