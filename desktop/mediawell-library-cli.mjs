#!/usr/bin/env node
// The only way to run the My library migration: a person gives this command. The support folder
// has no default, so nothing can reach real data by accident, and every change needs the
// --app-is-closed flag. See mediawell-library-migration.mjs.
import path from 'node:path';
import { requestContent } from './mediawell-content.mjs';
import { fileURLToPath } from 'node:url';
import { CHECKS, libraryStatus, oldPathsNote, startLibraryMigration, useLibrarySide } from './mediawell-library-migration.mjs';

const HELP = `MultiWell: move the existing library into the vault My library.

  node desktop/mediawell-library-cli.mjs selections VAULT_ID --support ABSOLUTE_FOLDER
  node desktop/mediawell-library-cli.mjs status    --support ABSOLUTE_FOLDER
  node desktop/mediawell-library-cli.mjs start     --support ABSOLUTE_FOLDER --app-is-closed
  node desktop/mediawell-library-cli.mjs use-vault --support ABSOLUTE_FOLDER --app-is-closed
  node desktop/mediawell-library-cli.mjs use-old   --support ABSOLUTE_FOLDER --app-is-closed

selections reads saved Selections from an open vault through the running app.
start      builds and proves the new library and leaves the old one live. Run it again to resume.
use-vault  makes My library the one MultiWell opens. The first time, it proves the whole new library
           again first, which can take as long as the checks in start, and shows each stage.
use-old    makes the old library the one MultiWell opens again.
--python   the interpreter for the catalogue helper (default: this checkout's .venv).
No command deletes the old library.
`;

const [command, ...rest] = process.argv.slice(2);
const option = name => { const at = rest.indexOf(name); return at >= 0 ? rest[at + 1] : undefined; };
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tools = { python: option('--python') || path.join(root, '.venv/bin/python'), engine: root };

async function main() {
  if (!['selections', 'status', 'start', 'use-vault', 'use-old'].includes(command)) { process.stdout.write(HELP); process.exitCode = command ? 1 : 0; return; }
  const support = option('--support');
  if (!support || !path.isAbsolute(support)) throw new Error('Give the support folder with --support and an absolute path.');
  if (command === 'selections') {
    const [id, flag, folder] = rest;
    if (!/^[0-9a-f]{32}$/.test(id ?? '') || flag !== '--support' || folder !== support || rest.length !== 3)
      throw new Error('Use selections VAULT_ID --support ABSOLUTE_FOLDER.');
    const result = await requestContent(support, { action: 'selection-list', id });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return;
  }
  if (command === 'status') { process.stdout.write(JSON.stringify(await libraryStatus({ support }), null, 2) + '\n'); return; }
  if (!rest.includes('--app-is-closed')) throw new Error('Quit MultiWell, then repeat this command with --app-is-closed.');
  const result = command === 'start' ? await startLibraryMigration({ support, ...tools, step: name => { if (name.endsWith(':recorded')) process.stderr.write(`${name.split(':')[0]}\n`); } })
    : await useLibrarySide({ support, ...tools, side: command === 'use-vault' ? 'vault' : 'old', step: name => { if (CHECKS[name]) process.stderr.write(`${CHECKS[name]}\n`); } });
  const summary = { outcome: result.outcome, live: result.state?.live ?? 'old', phase: result.state?.phase ?? 'none', counts: result.state?.counts ?? null };
  if (command === 'start' && result.state) Object.assign(summary, { oldPathsLeft: result.state.oldPathsLeft ?? {}, oldPaths: oldPathsNote(result.state.oldPathsLeft) });
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
}

main().catch(error => {
  process.stderr.write(`${error.message}\n`);
  if (error.unbound) process.stderr.write(`Sources that could not be matched: ${error.unbound.join(', ')}\n`);
  if (error.differences) process.stderr.write(`What differed: ${error.differences.join(', ')}\n`);
  process.exitCode = 1;
});
