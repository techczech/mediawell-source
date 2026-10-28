'use strict';
// Synthetic runtime-preparation fixtures: tiny pure-Python wheels written here (stored ZIP
// entries with real CRC-32 and RECORD hashes), a catalogue in the runtime-group manifest
// format, and an in-memory download transport keyed by pinned URL. No network, no real
// package, no model. Everything lives in a fresh folder under the repository's .build.
const fs = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const { createHash } = require('node:crypto');

const root = path.resolve(__dirname, '../../..');
const realManifest = require('../../../desktop-runtime/manifest-mediawell-runtime-groups.json');
const sha = data => createHash('sha256').update(data).digest('hex');
const record = data => 'sha256=' + createHash('sha256').update(data).digest('base64url');

// Short owned folder (socket paths stay under macOS's 103-byte limit).
async function scratch(t, prefix = 'rp-') {
  await fs.mkdir(path.join(root, '.build/runtime-preparation/tmp'), { recursive: true });
  const dir = await fs.mkdtemp(path.join(root, '.build/runtime-preparation/tmp', prefix));
  t.after(async () => { await fs.chmod(dir, 0o700).catch(() => {}); await fs.rm(dir, { recursive: true, force: true }); });
  return dir;
}

function zip(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, text] of entries) {
    const data = Buffer.from(text), file = Buffer.from(name), crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(file.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(file.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, file, data);
    centrals.push(central, file);
    offset += 30 + file.length + data.length;
  }
  const cd = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

// A pure-Python wheel with one module (and optional extra files such as a .pth).
async function buildWheel(dir, { name, version = '1.0', module, code = 'VALUE = 1\n', extra = {} }) {
  const dist = name.replace(/-/g, '_'), info = `${dist}-${version}.dist-info`;
  const files = [[`${module}/__init__.py`, code], ...Object.entries(extra),
    [`${info}/METADATA`, `Metadata-Version: 2.1\nName: ${name}\nVersion: ${version}\n`],
    [`${info}/WHEEL`, 'Wheel-Version: 1.0\nGenerator: mediawell-fixture\nRoot-Is-Purelib: true\nTag: py3-none-any\n']];
  files.push([`${info}/RECORD`, files.map(([n, t]) => `${n},${record(Buffer.from(t))},${Buffer.byteLength(t)}\n`).join('') + `${info}/RECORD,,\n`]);
  const data = zip(files), filename = `${dist}-${version}-py3-none-any.whl`;
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, filename), data);
  return { name, version, filename, sha256: sha(data), download_bytes: data.length, source: `https://files.pythonhosted.org/packages/fixture/${filename}`, file: path.join(dir, filename), data, module };
}

// Manifest-format catalogue source: groups name -> wheels; `real` adds the 27 real base
// artifacts to base (served from the owned cache by the transport, never downloaded).
function manifestOf(groups, { realBase = false } = {}) {
  const artifacts = new Map();
  const add = (wheel, group) => {
    const row = artifacts.get(wheel.name) || { name: wheel.name, version: wheel.version, filename: wheel.filename, source: wheel.source, sha256: wheel.sha256, download_bytes: wheel.download_bytes, installed_bytes: null, tags: wheel.tags || ['py3-none-any'], ownership: 'MediaWell staged runtime', groups: [] };
    if (!row.groups.includes(group)) row.groups.push(group);
    artifacts.set(wheel.name, row);
  };
  const real = realBase ? realManifest.artifacts.filter(a => a.groups.includes('base')) : [];
  for (const [group, wheels] of Object.entries(groups)) {
    for (const wheel of wheels) add(wheel, group);
    // Every group's closure includes base, as in the real export.
    if (group !== 'base') { for (const wheel of groups.base || []) add(wheel, group); for (const a of real) add(a, group); }
  }
  for (const a of real) add(a, 'base');
  const definitions = Object.fromEntries(Object.keys(groups).map(group => [group, { packages: [...artifacts.values()].filter(a => a.groups.includes(group)).map(a => a.name).sort() }]));
  return { schema_version: 1, target: realManifest.target, lock_sha256: sha('fixture-lock'), groups: definitions, artifacts: [...artifacts.values()].sort((a, b) => a.name.localeCompare(b.name)) };
}

// The app's runtime catalogue (what a staged environment must still match) in resources.
async function writeCatalogue(resources, manifest, models = {}) {
  await fs.mkdir(path.join(resources, 'engine'), { recursive: true });
  await fs.writeFile(path.join(resources, 'engine/runtime-catalogue-mediawell.json'), JSON.stringify({ manifest, models }));
}

// Download transport serving pinned URLs from memory or the owned real-base cache.
function transportOf(wheels, { cache = null, mutate = {} } = {}) {
  const calls = [];
  const transport = async (url, { signal }) => {
    calls.push(url);
    const wheel = wheels.find(w => w.source === url);
    let data = wheel?.data;
    if (!data && cache) {
      const artifact = realManifest.artifacts.find(a => a.source === url);
      if (artifact) data = await fs.readFile(path.join(cache, artifact.filename));
    }
    if (!data) throw new Error('not served');
    const change = mutate[url] || mutate['*'];
    const result = change ? await change(data, { signal }) : { length: data.length, body: [data] };
    return result;
  };
  transport.calls = calls;
  return transport;
}

// Runtime-record windows (activation record, legacy boot file). Runs `swap` (synchronous)
// once, immediately before the n-th such write from now touches the filesystem: the
// earlier path-based writer's temporary open, or the start of the descriptor writer's
// helper (RuntimeEnvironments spawns nothing else). With `inside` (Python), the swap runs
// in the helper instead, after it has opened its folders. `fired()`: the window was hit.
const AFTER_OPEN = "name, data = req['name'], req['text'].encode()";
function beforeRuntimeWrite(environments, n, swap, { inside = null } = {}) {
  const fsp = require('node:fs/promises');
  const open = fsp.open, spawnProcess = environments.spawnProcess;
  let count = 0, fired = false;
  const due = () => ++count === n;
  fsp.open = async function (name, ...rest) {
    if (!inside && /\/\.(active-runtime\.json|sitecustomize\.py)\.[a-f0-9]{16}\.tmp$/.test(String(name)) && due()) { fired = true; swap(); }
    return open.call(this, name, ...rest);
  };
  if (spawnProcess) environments.spawnProcess = (executable, args, options) => {
    if (due()) {
      fired = true;
      if (!inside) swap();
      else if (args.some(arg => arg.includes(AFTER_OPEN))) args = args.map(arg => arg.replace(AFTER_OPEN, inside + '\n' + AFTER_OPEN));
      else throw new Error('helper window not found');
    }
    return spawnProcess(executable, args, options);
  };
  return { fired: () => fired, restore: () => { fsp.open = open; if (spawnProcess) environments.spawnProcess = spawnProcess; } };
}

// What must stay identical for a file MediaWell does not own: bytes, inode and time.
async function facts(file) {
  const stat = await fs.lstat(file, { bigint: true });
  return { bytes: await fs.readFile(file, 'utf8'), ino: String(stat.ino), mtime: String(stat.mtimeNs) };
}

module.exports = { scratch, buildWheel, manifestOf, transportOf, writeCatalogue, sha, root, realManifest, beforeRuntimeWrite, facts };
