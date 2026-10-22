'use strict';

const { exactOrigin } = require('./archive-security.cjs');

function mediaTarget(url, origin) {
  if (!exactOrigin(url, origin)) return null;
  const parsed = new URL(url);
  const match = parsed.pathname.match(/^\/api\/media\/([A-Za-z0-9_-]{1,128})$/);
  if (!match || parsed.search || parsed.hash && !/^#t=\d+(?:\.\d{1,6})?$/.test(parsed.hash)) return null;
  const start = parsed.hash ? Number(parsed.hash.slice(3)) : 0;
  if (!Number.isFinite(start) || start < 0 || start > 31_536_000) return null;
  return { id: match[1], start };
}

class ArchiveMediaWindows {
  constructor({ BrowserWindow, session, runtime, parent, hidden, trustedContents }) {
    Object.assign(this, { BrowserWindow, session, runtime, parent, hidden, trustedContents });
    this.windows = new Set();
  }

  async open(id, start = 0) {
    this.lastError = null;
    // The catalogue endpoint, rather than a filesystem path, is the only media capability.
    const origin = this.runtime.origin;
    const target = mediaTarget(`${origin}/api/media/${id}#t=${start}`, origin);
    if (!target || target.id !== id || target.start !== start || this.runtime.state.status !== 'ready') throw new Error('Choose an available catalogue recording.');
    const url = `${origin}/archive-player.html?recording=${encodeURIComponent(id)}&start=${start}`;
    if (this.windows.size >= 4) throw new Error('Close another original-recording window first.');
    const media = new this.BrowserWindow({
      parent: this.parent, title: 'Archive Search | Original recording', width: 1000, height: 700,
      show: false,
      webPreferences: { session: this.session, contextIsolation: true, sandbox: true, nodeIntegration: false, nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false, webSecurity: true, webviewTag: false, backgroundThrottling: false, devTools: false },
    });
    const contentsId = media.webContents.id;
    this.windows.add(media);
    this.trustedContents.add(contentsId);
    media.once('closed', () => { this.windows.delete(media); this.trustedContents.delete(contentsId); });
    const allowed = candidate => candidate === url && exactOrigin(candidate, this.runtime.origin);
    media.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    media.webContents.on('will-attach-webview', event => event.preventDefault());
    media.webContents.on('will-navigate', (event, candidate) => { if (!allowed(candidate)) event.preventDefault(); });
    media.webContents.on('will-redirect', (event, candidate) => { if (!allowed(candidate)) event.preventDefault(); });
    media.webContents.on('will-frame-navigate', details => { if (!details.isMainFrame || !allowed(details.url)) details.preventDefault(); });
    try {
      await media.loadURL(url);
      media.originalReady = true;
      if (!this.hidden && !media.isDestroyed()) media.show();
      return media;
    } catch (error) {
      const code = typeof error.code === 'string' && /^[A-Z_0-9-]+$/.test(error.code) ? error.code : 'LOAD_FAILED';
      this.lastError = `The original recording could not be opened (${code}). Check that its source is still available.`;
      media.destroy();
      throw new Error(this.lastError);
    }
  }

  close() { for (const window of this.windows) window.destroy(); }
}

module.exports = { mediaTarget, ArchiveMediaWindows };
