import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { normaliseWorkerAddress, values } from '../shared/mediawell-shell.mjs';

const MODEL_ACCESS_BYTES = 256;

async function modelAccess(request, response, answer) {
  try {
    let body = '';
    for await (const chunk of request) {
      body += chunk;
      if (body.length > MODEL_ACCESS_BYTES) throw new Error();
    }
    if (!answer) throw new Error();
    const asked = JSON.parse(body);
    const value = JSON.stringify(await answer(asked));
    response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Connection': 'close' });
    response.end(value);
  } catch {
    response.writeHead(503, { 'Connection': 'close' }); response.end();
  }
}

export async function startSettingsBroker(store, slots) {
  const token = randomBytes(32).toString('hex');
  let active = Promise.resolve();
  // What may a vault do with models, and the key if it may send (mediawell-model-keys.mjs). Set once
  // vaults exist. Until then the broker refuses, and the engine counts every vault as Local only.
  let models = null, polyscriptorKeys = null, transkribus = null;
  const server = http.createServer((request, response) => {
    const supplied = Buffer.from(request.headers.authorization || '');
    const expected = Buffer.from('Bearer ' + token);
    const known = (request.method === 'GET' && request.url === '/settings') || (request.method === 'POST' && ['/model-access', '/polyscriptor-key', '/transkribus'].includes(request.url));
    if (!known || request.headers.origin || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      response.writeHead(403); response.end(); return;
    }
    if (request.method === 'POST') {
      void modelAccess(request, response, request.url === '/model-access' ? models : request.url === '/polyscriptor-key' ? polyscriptorKeys : transkribus);
      return;
    }
    // Serialize reloads; the shared store always reads under its own file lock.
    active = active.catch(() => {}).then(async () => {
      try {
        await store.reload();
        if (store.problem()) throw new Error();
        const current = values(store.view());
        const { inference_mode, remote_url, remote_consent } = current;
        const saved = await slots.get('remote_token');
        const credential = saved ? JSON.parse(saved) : null;
        const remote_token = credential && normaliseWorkerAddress(credential.url) === remote_url ? credential.token : '';
        if (remote_token && (typeof remote_token !== 'string' || remote_token.length > 4096 || /[\r\n\0]/.test(remote_token))) throw new Error();
        const ollamaSaved = await slots.get('ollama_token');
        const ollamaCredential = ollamaSaved ? JSON.parse(ollamaSaved) : null;
        const ollama_token = ollamaCredential && normaliseWorkerAddress(ollamaCredential.url) === current.ollama_url && ollamaCredential.model === current.ollama_model && ollamaCredential.digest === current.ollama_digest ? ollamaCredential.token : '';
        if (ollama_token && (typeof ollama_token !== 'string' || ollama_token.length > 4096 || /[\r\n\0]/.test(ollama_token))) throw new Error();
        const roles = Object.fromEntries(Object.entries(current).filter(([key]) => key.endsWith('_route') || key.endsWith('_consent') || ['ollama_url','ollama_model','ollama_digest'].includes(key)));
        response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Connection': 'close' });
        response.end(JSON.stringify({ inference_mode, remote_url, remote_consent, remote_token, ...roles, ollama_token }));
      } catch {
        response.writeHead(503); response.end();
      }
    });
  });
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { origin: `http://127.0.0.1:${server.address().port}`, token, serveModels(answer) { models = asked => answer(asked.vaultId, asked.provider); },
    servePolyscriptorKeys(answer) { polyscriptorKeys = answer; },
    serveTranskribus(answer) { transkribus = answer; },
    close: async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await active.catch(() => {}); },
  };
}
