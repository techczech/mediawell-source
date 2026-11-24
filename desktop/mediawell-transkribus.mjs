// READ-COOP account operations stay in main. The engine only receives a short-lived
// access token from the authenticated settings broker, for an unlocked vault.
import { createHash, randomUUID } from 'node:crypto';
import { request } from 'node:https';
import { BrowseRefused } from './mediawell-browse.mjs';

const TOKEN_URL = 'https://account.readcoop.eu/auth/realms/readcoop/protocol/openid-connect/token';
const MODELS_URL = 'https://transkribus.eu/TrpServer/rest/models/text/';
const CLIENT = 'processing-api-client';
const SLOT = 'transkribus-recognition';
const MODEL_ID = /^[1-9][0-9]{0,9}$/;
const CONNECTION = /^tr-[a-f0-9]{32}$/;
const TOKEN = /^[A-Za-z0-9._~+\/=-]{1,16384}$/;
const OFF = 'Live Transkribus access is off.';
const SIGN_IN = 'READ-COOP did not accept this sign-in. Check your account details and sign in again.';
const NETWORK = 'READ-COOP could not be reached safely. Check the connection and try again.';
const KEYCHAIN = 'The Transkribus session could not be saved in macOS Keychain.';
const PLAN = 'Confirm that this account has Transkribus API access on the Scholar plan or above.';
const MODEL_MISSING = 'READ-COOP could not find that recognition model for this account. Check the model ID and access in Transkribus.';
const hash = token => createHash('sha256').update(token).digest('hex');
const validModelId = id => typeof id === 'string' && MODEL_ID.test(id) && id.trim() === id && Number(id) <= 2147483647;
const validToken = token => typeof token === 'string' && TOKEN.test(token) && token.trim() === token;

function httpsJson(url, { method, headers, body }) {
  return new Promise((resolve, reject) => {
    const req = request(url, { method, agent: false, headers, signal: AbortSignal.timeout(8000) }, response => {
      const fail = () => reject(new Error(NETWORK));
      response.on('error', fail);
      const status = response.statusCode;
      if (status >= 300 && status < 400 || response.headers.location ||
          ![undefined, 'identity'].includes(response.headers['content-encoding'])) {
        response.destroy();
        fail();
        return;
      }
      if (status !== 200) {
        response.destroy();
        resolve({ status });
        return;
      }
      let length = 0;
      const chunks = [];
      response.on('data', chunk => {
        length += chunk.length;
        if (length > 1024 * 1024) { response.destroy(); fail(); }
        else chunks.push(chunk);
      });
      response.on('end', () => {
        try { resolve({ status, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); }
        catch { fail(); }
      });
    });
    req.on('error', () => reject(new Error(NETWORK)));
    req.end(body);
  });
}

async function exchange(http, method, url, headers, body) {
  const model = url.startsWith(MODELS_URL) && validModelId(url.slice(MODELS_URL.length));
  if (!(method === 'POST' && url === TOKEN_URL || method === 'GET' && model)) {
    throw new BrowseRefused(NETWORK);
  }
  try { return await http(url, { method, headers: { 'Accept-Encoding': 'identity', ...headers }, body }); }
  catch { throw new BrowseRefused(NETWORK); }
}

async function tokens(http, grant, priorRefresh) {
  const body = new URLSearchParams({ client_id: CLIENT, ...grant }).toString();
  const { status, data } = await exchange(http, 'POST', TOKEN_URL, {
    'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body),
  }, body);
  if (status === 400 || status === 401 || status === 403) throw new BrowseRefused(SIGN_IN);
  const refresh = data?.refresh_token ?? priorRefresh;
  if (status !== 200 || !validToken(data?.access_token) || !validToken(refresh) ||
      !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0) throw new BrowseRefused(NETWORK);
  return { access: data.access_token, refresh, expires: Date.now() + Math.min(data.expires_in, 3600) * 1000 };
}

async function lookup(http, id, session, credentials) {
  const { status, data } = await exchange(http, 'GET', MODELS_URL + id, { Authorization: 'Bearer ' + session.access });
  if ([401, 403, 404].includes(status)) throw new BrowseRefused(MODEL_MISSING);
  const reported = data?.htrId ?? data?.modelId ?? data?.id;
  const name = data?.name;
  if (status !== 200 || (reported !== undefined && String(reported) !== id) ||
      typeof name !== 'string' || !name.trim() || name.length > 160 || /[\p{Cc}\p{Cs}]/u.test(name) ||
      [session.access, session.refresh, ...credentials].some(value => value && name.includes(value))) {
    throw new BrowseRefused('READ-COOP returned an unrecognised model entry. Check the model in Transkribus.');
  }
  return { id, name };
}

function signInInput(input) {
  const { email, password, modelIds, planConfirmed } = input ?? {};
  if (typeof email !== 'string' || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      typeof password !== 'string' || !password || password.length > 1024 ||
      !Array.isArray(modelIds) || modelIds.length < 1 || modelIds.length > 8 ||
      new Set(modelIds).size !== modelIds.length || !modelIds.every(validModelId)) {
    throw new BrowseRefused('Enter your account email, password and up to eight Transkribus model IDs.');
  }
  if (planConfirmed !== true) throw new BrowseRefused(PLAN);
  return { email, password, modelIds };
}

export function createTranskribus({ keychain, allowedVault, enabled = false, http = httpsJson }) {
  let active = Promise.resolve(), cached = null, draft = null, draftTimer;
  const clearDraft = () => { clearTimeout(draftTimer); draft = null; };
  const serial = work => {
    const result = active.then(work);
    active = result.catch(() => {});
    return result;
  };
  const enabledOnly = () => { if (!enabled) throw new BrowseRefused(OFF); };

  async function saved() {
    const raw = await keychain.get(SLOT);
    if (!raw) return null;
    try {
      const row = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
      if (!CONNECTION.test(row.id) || typeof row.email !== 'string' ||
          !Array.isArray(row.models) || row.models.length > 8 ||
          !row.models.every(model => validModelId(model.id) && typeof model.name === 'string') ||
          !validToken(row.refresh)) throw new Error();
      return row;
    } catch { throw new BrowseRefused(KEYCHAIN); }
  }

  async function save(row) {
    // base64url protects the Keychain helper's stdin grammar. This is one Keychain
    // item so account rotation cannot leave metadata pointing at another login.
    const encoded = Buffer.from(JSON.stringify(row)).toString('base64url');
    if (!await keychain.set(SLOT, encoded) || await keychain.get(SLOT) !== encoded) throw new BrowseRefused(KEYCHAIN);
  }

  const catalogue = row => row ? { id: row.id, models: row.models } : null;
  return {
    settings: (action, input) => serial(async () => {
      if (action === 'list') {
        const row = enabled ? await saved() : null;
        return { enabled, connection: row ? { ...catalogue(row), email: row.email } : null };
      }
      enabledOnly();
      if (action === 'close') {
        if (input === draft?.row.id) clearDraft();
        return;
      }
      if (action === 'disconnect') {
        clearDraft();
        cached = null;
        await keychain.remove(SLOT);
        if (await keychain.has(SLOT)) throw new BrowseRefused('The Transkribus session could not be removed from macOS Keychain.');
        return { enabled, connection: null };
      }
      if (action === 'save') {
        if (!draft || draft.row.id !== input) throw new BrowseRefused('The Transkribus check expired. Sign in and check access again.');
        const { row, access, expires } = draft;
        await save(row);
        clearDraft();
        cached = { id: row.id, access, expires };
        return { enabled, connection: { ...catalogue(row), email: row.email } };
      }
      if (action !== 'check') throw new BrowseRefused('Choose a Transkribus account action.');
      clearDraft();
      const { email, password, modelIds } = signInInput(input);
      const session = await tokens(http, { grant_type: 'password', username: email, password });
      const models = await Promise.all(modelIds.map(id => lookup(http, id, session, [email, password])));
      const row = { id: 'tr-' + randomUUID().replaceAll('-', ''), email, models, refresh: session.refresh };
      draft = { row, access: session.access, expires: session.expires };
      draftTimer = setTimeout(clearDraft, 180_000);
      draftTimer.unref();
      return { ...catalogue(row), email };
    }),
    broker: asked => serial(async () => {
      if (!enabled) return { connection: null };
      if (asked.action === 'catalogue') return { connection: catalogue(await saved()) };
      if (asked.action !== 'access' || typeof asked.id !== 'string' || !CONNECTION.test(asked.id) ||
          asked.rejected !== undefined && !/^[a-f0-9]{64}$/.test(asked.rejected)) return {};
      const revision = await allowedVault(asked.vaultId);
      if (!revision) return {};
      const row = await saved();
      if (!row || row.id !== asked.id || await allowedVault(asked.vaultId) !== revision) return {};
      if (cached?.id !== row.id || cached.expires <= Date.now() + 5000 || hash(cached.access) === asked.rejected) {
        cached = null;
        const session = await tokens(http, { grant_type: 'refresh_token', refresh_token: row.refresh }, row.refresh);
        if (session.refresh !== row.refresh) await save({ ...row, refresh: session.refresh });
        cached = { id: row.id, access: session.access, expires: session.expires };
      }
      return await allowedVault(asked.vaultId) === revision ? { access: cached.access } : {};
    }),
  };
}
