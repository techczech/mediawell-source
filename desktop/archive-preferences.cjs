'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

const MAX_BYTES = 256 * 1024;
const KEYS = ['dark', 'dimensions', 'includeFrames', 'bindings'];
const COMMANDS = new Set(('palette search library settings help context inspector run ask clear play copy refresh ' +
  'desktop-archive desktop-models desktop-inference desktop-import-files desktop-import-folder desktop-import-zip ' +
  'desktop-process-start desktop-process-pause desktop-process-resume desktop-process-retry desktop-export desktop-refresh ' +
  'desktop-retry desktop-test desktop-save-inference desktop-local desktop-clear-credential').split(' '));

function defaultPreferences() { return { prefs: { dark: false, dimensions: 768, includeFrames: true, bindings: {} }, history: [] }; }

function object(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) throw new TypeError('Unsupported preference fields.');
}

function bindings(value) {
  object(value, Object.keys(value || {}));
  if (Object.keys(value).length > 64) throw new TypeError('Too many keyboard bindings.');
  const result = {};
  for (const [id, shortcut] of Object.entries(value)) {
    if (!COMMANDS.has(id) && !/^desktop-(download|cancel|licence)-(embedding|transcription|generation)$/.test(id)) throw new TypeError('Unknown preference command.');
    if (typeof shortcut !== 'string' || shortcut.length > 80) throw new TypeError('Invalid keyboard binding.');
    if (shortcut) {
      const match = shortcut.match(/^((?:(?:Meta|Control|Alt|Shift)\+)+)(.+)$/u);
      const modifiers = match?.[1].split('+').filter(Boolean) || [];
      const key = match?.[2] || '';
      const supportedKey = (Array.from(key).length === 1 && !/\p{C}/u.test(key)) || /^(?:enter|escape|tab|backspace|delete|insert|home|end|pageup|pagedown|arrowup|arrowdown|arrowleft|arrowright|f(?:[1-9]|1[0-9]|2[0-4]))$/.test(key);
      if (!match || !supportedKey || !modifiers.some(key => ['Meta', 'Control', 'Alt'].includes(key)) || new Set(modifiers).size !== modifiers.length) throw new TypeError('Invalid keyboard shortcut.');
    }
    result[id] = shortcut;
  }
  return result;
}

function valueFor(key, value) {
  if ((key === 'dark' || key === 'includeFrames') && typeof value === 'boolean') return value;
  if (key === 'dimensions' && [128, 256, 512, 768].includes(value)) return value;
  if (key === 'bindings') return bindings(value);
  throw new TypeError('Invalid preference value.');
}

function validatePreferences(snapshot) {
  object(snapshot, ['prefs', 'history']);
  object(snapshot.prefs, KEYS);
  const prefs = Object.fromEntries(KEYS.map(key => [key, valueFor(key, snapshot.prefs[key])]));
  if (!Array.isArray(snapshot.history) || snapshot.history.length > 30) throw new TypeError('Invalid preference history.');
  const history = snapshot.history.map(change => {
    object(change, ['key', 'before', 'after', 'at']);
    if (!KEYS.includes(change.key) || typeof change.at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(change.at) || !Number.isFinite(Date.parse(change.at))) throw new TypeError('Invalid preference change.');
    return { key: change.key, before: valueFor(change.key, change.before), after: valueFor(change.key, change.after), at: change.at };
  });
  const result = { prefs, history };
  if (Buffer.byteLength(JSON.stringify(result)) > MAX_BYTES) throw new TypeError('Preferences are too large.');
  return result;
}

class ArchivePreferences {
  constructor(support) {
    this.directory = path.join(support, 'preferences');
    this.filename = path.join(this.directory, 'preferences-archive-search.json');
    this.pending = Promise.resolve();
  }

  async load() {
    await this.pending;
    let file;
    try {
      file = await fs.open(this.filename, constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('Invalid preference storage.');
      await file.chmod(0o600);
      return validatePreferences(JSON.parse(await file.readFile('utf8')));
    } catch (error) {
      if (error.code === 'ENOENT') return defaultPreferences();
      throw new Error('Saved preferences could not be loaded.');
    } finally { await file?.close(); }
  }

  save(snapshot) {
    const verified = validatePreferences(snapshot);
    const operation = this.pending.then(async () => {
      await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
      await fs.chmod(this.directory, 0o700);
      const temporary = path.join(this.directory, `.preferences-${randomBytes(12).toString('hex')}.tmp`);
      try {
        await fs.writeFile(temporary, JSON.stringify(verified), { mode: 0o600, flag: 'wx' });
        await fs.rename(temporary, this.filename);
      } catch { throw new Error('Preferences could not be saved. Check available disk space.'); }
      finally { await fs.rm(temporary, { force: true }); }
    });
    this.pending = operation.catch(() => {});
    return operation;
  }

  flush() { return this.pending; }
}

module.exports = { ArchivePreferences, defaultPreferences, validatePreferences };
