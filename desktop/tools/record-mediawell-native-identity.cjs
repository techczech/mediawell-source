'use strict';
// Native identities for a freshly staged tree, for stage-mediawell-base-engine.py: the same
// implementation the app verifies with (desktop/mediawell-native-identity.cjs).
//   node desktop/tools/record-mediawell-native-identity.cjs <root>  < JSON list of relative paths
// Prints { "<rel>": { sha256, bytes, native | unsupported } } for every listed file that is
// native (Mach-O or universal magic); other files are omitted. Files are read without
// following links; the caller compares sha256/bytes with its own reading.
const path = require('node:path');
const { createHash } = require('node:crypto');
const { nativeIdentity, readRegular } = require('../mediawell-native-identity.cjs');

const safeRelative = rel => typeof rel === 'string' && rel.length > 0 && rel.length <= 4096 && !rel.startsWith('/') && !rel.includes('\\') && !rel.includes('\0') && rel.split('/').every(part => part && part !== '.' && part !== '..');

(async () => {
  const root = process.argv[2];
  if (!root || !path.isAbsolute(root)) throw new Error('Give the absolute staged folder.');
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const list = JSON.parse(input);
  if (!Array.isArray(list) || !list.every(safeRelative)) throw new Error('Expected a list of relative paths.');
  const out = {};
  for (const rel of list) {
    const bytes = await readRegular(path.join(root, rel), 2 ** 31 - 1);
    const found = nativeIdentity(bytes);
    if (!found) continue;
    out[rel] = { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, ...found };
  }
  process.stdout.write(JSON.stringify(out) + '\n');
})().catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
