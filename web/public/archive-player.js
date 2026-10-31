'use strict';
const parameters = new URLSearchParams(location.search);
const recording = parameters.get('recording') || '';
const start = Number(parameters.get('start') || 0);
const video = document.querySelector('video');
const image = document.querySelector('img');
const status = document.querySelector('[role="status"]');
async function inspect() {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(recording) || !Number.isFinite(start) || start < 0 || start > 31536000) {
    status.textContent = 'Choose a source from MultiWell.'; return;
  }
  try {
    const response = await fetch(`/api/recordings/${encodeURIComponent(recording)}/source`);
    if (!response.ok) throw new Error();
    const source = await response.json();
    document.title = source.media_kind === 'image' ? 'MultiWell — Original image' : 'MultiWell — Original recording';
    const fail = () => { status.hidden = false; status.textContent = 'The original source is unavailable, changed or unsupported. Locate it again using Add files.'; };
    if (source.media_kind === 'image') {
      video.hidden = true; image.hidden = false; image.alt = source.title;
      image.addEventListener('load', () => { status.textContent = `${source.width} × ${source.height} · ${source.mime_type}`; });
      image.addEventListener('error', fail); image.src = source.image_url;
    } else {
      video.addEventListener('loadedmetadata', () => { video.currentTime = Math.min(start, Number.isFinite(video.duration) ? video.duration : start); status.hidden = true; });
      video.addEventListener('error', fail); video.src = source.media_url;
    }
  } catch { status.textContent = 'The source is unavailable. Locate it again using Add files.'; }
}
void inspect();
