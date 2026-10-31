'use strict';

const { pathToFileURL } = require('node:url');

const MODEL_LICENCE_URLS = new Set([
  'https://huggingface.co/google/embeddinggemma-2',
  'https://huggingface.co/mlx-community/parakeet-tdt-0.6b-v3',
  'https://huggingface.co/Qwen/Qwen2.5-VL-3B-Instruct/blob/main/LICENSE',
]);

function modelLicenceURL(url) { return MODEL_LICENCE_URLS.has(url); }

function exactOrigin(url, origin) {
  if (!origin) return false;
  try {
    const parsed = new URL(url);
    return parsed.origin === origin && !parsed.username && !parsed.password;
  } catch { return false; }
}

function bootstrapURL(filename) { return pathToFileURL(filename).href; }

function trustedDocument(url, bootstrap, origin) {
  if (url === bootstrap) return true;
  if (!exactOrigin(url, origin)) return false;
  const parsed = new URL(url);
  return parsed.pathname === '/' && !parsed.search;
}

function validateSender(event, contents, bootstrap, origin) {
  if (!contents || event.sender !== contents || !event.senderFrame ||
      event.senderFrame !== contents.mainFrame ||
      !trustedDocument(event.senderFrame.url, bootstrap, origin)) {
    throw new Error('This action is available only in MultiWell.');
  }
}

function chooseKind(kind) {
  if (!['files', 'folder', 'archive'].includes(kind)) throw new TypeError('Choose files, folder or archive.');
  return kind;
}

function allowNavigation(url, bootstrap, origin) {
  if (trustedDocument(url, bootstrap, origin)) return true;
  return exactOrigin(url, origin) && /^\/api\/media\/[A-Za-z0-9_-]+$/.test(new URL(url).pathname);
}

// The engine's folder-grant routes and their main-only capability header. A renderer
// request to them is cancelled, and the header is never forwarded from a renderer.
const BROWSE_CONTROL_HEADER = 'x-mediawell-browse-control';
function browseControlRoute(url) {
  try { return /\/api\/+browse-control(?:\/|$)/.test(decodeURIComponent(new URL(url).pathname).toLowerCase()); } catch { return true; }
}

function requestHeaders(details, origin, token, contentsId) {
  const headers = { ...details.requestHeaders };
  for (const key of Object.keys(headers)) {
    if (['authorization', BROWSE_CONTROL_HEADER].includes(key.toLowerCase())) delete headers[key];
  }
  const owned = contentsId instanceof Set ? contentsId.has(details.webContentsId) : details.webContentsId === contentsId;
  if (exactOrigin(details.url, origin) && owned) {
    headers.Authorization = `Bearer ${token}`;
    headers.Origin = origin;
  }
  return headers;
}

// The page policy the main process puts on every engine response. Pictures reach the page as
// blob: URLs (the preview queue fetches, checks and then hands the bytes to <img>), so img-src needs blob:.
const ENGINE_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

module.exports = { ENGINE_CSP, exactOrigin, bootstrapURL, trustedDocument, validateSender, chooseKind, allowNavigation, requestHeaders, modelLicenceURL, browseControlRoute };
