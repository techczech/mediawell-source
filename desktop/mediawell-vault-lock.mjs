// The person's command that locks a vault Local only for good (`mediawell vault lock-local-only`).
// Ticket 26 runs it when the CARE vault is made. The running app rewrites the vault store, so the
// app must be closed: the person says so and the app's own traces must agree. There is no undo.
import path from 'node:path';
import { appActive } from './mediawell-migration.mjs';
import { BrowseRefused } from './mediawell-browse.mjs';
import { lockLocalOnly } from './mediawell-vaults.mjs';

const refused = text => Object.assign(new Error(text), { code: 'MEDIAWELL_VAULT_LOCK' });
const USE = 'Use: mediawell vault lock-local-only VAULT_ID --app-is-closed. There is no undo.';

export async function lockVault(support, args) {
  const ids = args.filter(value => value !== '--app-is-closed');
  if (ids.length !== 1 || ids[0].startsWith('-')) throw refused(USE);
  if (!args.includes('--app-is-closed')) throw refused('Quit MultiWell, then repeat this command with --app-is-closed. There is no undo.');
  if (await appActive({ profile: path.join(support, 'browser'), content: path.join(support, 'cli', 'socket'), dataRoots: [], tools: null })) throw refused('MultiWell appears to be running. Quit it, then try again.');
  try { return await lockLocalOnly(support, ids[0]); }
  catch (error) { throw error instanceof BrowseRefused ? refused(error.message) : error; }
}
