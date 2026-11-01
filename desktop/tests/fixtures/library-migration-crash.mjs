// Runs one migration command in its own process and kills that process, with no chance to tidy
// up, the moment it reaches the named step: a real crash, not a thrown error.
import { startLibraryMigration, useLibrarySide } from '../../mediawell-library-migration.mjs';

const { command, crashAt, occurrence = 1, ...options } = JSON.parse(process.argv[2]);
let seen = 0;
const step = name => { if (name === crashAt && ++seen === occurrence) process.kill(process.pid, 'SIGKILL'); };
const run = command === 'start' ? startLibraryMigration : useLibrarySide;
await run({ ...options, step, volumeOf: async () => null });
