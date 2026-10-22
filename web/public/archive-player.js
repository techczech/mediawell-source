'use strict';
const parameters = new URLSearchParams(location.search);
const recording = parameters.get('recording') || '';
const start = Number(parameters.get('start') || 0);
const video = document.querySelector('video');
const status = document.querySelector('[role="status"]');
if (!/^[A-Za-z0-9_-]{1,128}$/.test(recording) || !Number.isFinite(start) || start < 0 || start > 31536000) {
  status.textContent = 'Choose a recording from Archive Search.';
} else {
  video.addEventListener('loadedmetadata', () => { video.currentTime = Math.min(start, Number.isFinite(video.duration) ? video.duration : start); status.hidden = true; });
  video.addEventListener('error', () => { status.hidden = false; status.textContent = 'This recording could not be played. Check that the original source is available and uses a supported media format.'; });
  video.src = `/api/media/${encodeURIComponent(recording)}`;
}
