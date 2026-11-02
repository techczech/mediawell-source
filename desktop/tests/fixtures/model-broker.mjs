// The real settings broker and model access, with a fake keychain and vault store, for
// tests/test_model_sources.py. Prints where it is, and stops when its standard input closes.
import { startSettingsBroker } from '../../mediawell-settings-broker.mjs';
import { createModelKeys, modelAccess } from '../../mediawell-model-keys.mjs';

const [open, key] = process.argv.slice(2);
const held = new Map([['openai', key]]);
const keychain = { has: async id => held.has(id), get: async id => held.get(id) ?? null, set: async () => false, remove: async () => false };
const broker = await startSettingsBroker({}, {});
broker.serveModels(modelAccess({ keys: createModelKeys({ keychain, runtime: {} }), vaults: { localOnly: async id => id !== open } }));
process.stdout.write(`${broker.origin} ${broker.token}\n`);
process.stdin.resume();
process.stdin.on('end', async () => { await broker.close(); process.exit(0); });
