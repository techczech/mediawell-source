'use strict';

async function restoreArchiveRenderer({ window, runtime, bootstrapFile }) {
  if (window.isDestroyed()) return;
  if (runtime.state.status === 'ready' && runtime.origin) {
    try {
      const response = await runtime.request('/api/desktop/state', { timeout: 2500 });
      if (!response.ok) throw new Error('Engine unavailable');
      await response.body?.cancel();
      await window.loadURL(runtime.origin);
      return;
    } catch {
      runtime.update('error', 'renderer', 'The application could not reconnect to the archive engine.', 'Choose Retry to reconnect. Your recordings and index are preserved.');
    }
  }
  if (!window.isDestroyed()) await window.loadFile(bootstrapFile);
}

module.exports = { restoreArchiveRenderer };
