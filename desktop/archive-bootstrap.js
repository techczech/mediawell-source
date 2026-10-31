'use strict';

const desktop = window.archiveDesktop;
const statusText = document.getElementById('status');
const errorText = document.getElementById('error');
const progress = document.getElementById('progress');
const prepare = document.getElementById('prepare-runtime');
const retry = document.getElementById('retry-runtime');
document.getElementById('version').textContent = `Version ${desktop.version}`;
let busy = false;

async function refresh() {
  try {
    const state = await desktop.runtimeStatus();
    statusText.textContent = state.message;
    errorText.textContent = state.error || '';
    errorText.hidden = !state.error;
    const active = ['checking', 'installing', 'starting'].includes(state.status);
    const missing = state.status === 'needs-install';
    prepare.disabled = !missing || busy;
    prepare.hidden = !missing;
    document.getElementById('runtime-heading').textContent = missing || state.status === 'installing'
      ? 'Prepare the missing runtime' : 'Starting the library engine';
    document.getElementById('runtime-detail').textContent = missing || state.status === 'installing'
      ? 'The included engine could not be used. Downloading the fallback runtime needs an internet connection and additional disk space.'
      : 'The included basic engine opens your library without a package download.';
    retry.hidden = state.status !== 'error';
    retry.disabled = busy;
    progress.hidden = !active;
    if (typeof state.progress === 'number') { progress.max = 1; progress.value = state.progress; }
    else progress.removeAttribute('value');
  } catch {
    errorText.textContent = 'The desktop connection was interrupted. Close and reopen MultiWell.';
    errorText.hidden = false;
  }
}

async function act(action) {
  busy = true;
  prepare.disabled = true;
  retry.disabled = true;
  try { await action(); }
  catch { errorText.textContent = 'Setup could not start. Close and reopen MultiWell, then retry.'; errorText.hidden = false; }
  finally { busy = false; await refresh(); }
}
prepare.addEventListener('click', () => act(() => desktop.prepareRuntime()));
retry.addEventListener('click', () => act(() => desktop.retryRuntime()));
void refresh();
setInterval(refresh, 500);
