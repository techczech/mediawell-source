'use strict';
// Preparation of one staged package environment under
// <support>/runtime/environments/<id>/, never the active one:
//
//   owned.json          written first, exclusively, in a folder this module created
//   progress.json       durable phase and per-artifact progress (atomic rewrites)
//   wheels/             reviewed pinned wheels, each verified by SHA-256 and exact length
//   requirements.txt    the reviewed closure, hash-locked
//   environment/        site-packages/ + boot/sitecustomize.py, written by the bundled uv
//   uv-cache/           uv's cache for this install only; removed after it
//   install-output.json what one install attempt wrote (every entry's device, inode,
//                       size and modification time), taken once its tool group is gone
//   environment.json    the verified receipt (complete file list); its presence = verified
//
// Phases: checking -> downloading -> measuring -> installing -> testing -> recording.
// A pause, cancel, failure or crash at any point leaves the active environment and the
// library untouched; a stage without environment.json is never started. Resume rechecks
// every retained wheel by hash and length and restarts an interrupted install from
// scratch. Downloads go only to the reviewed artifact's own URL, on an allowlisted host,
// bounded to its locked length.
//
// Ownership. The stage folder and its wheels folder are recorded by device and inode when
// created; a wheel by the inode of the file this module wrote; install output by the
// snapshot above. Removal is done by the bundled Python (OWNED below) through folder
// descriptors opened without following links from the recorded stage folder, so a
// folder replaced by a link, or a replaced or changed entry, is never followed or
// removed; it is kept and reported. An entry is removed only when it is still the one
// recorded (or, for this module's own records, has exactly their format and id).
// Install output that cannot be proven (a crash before its snapshot, a folder that
// existed before installation) is moved aside within the stage, kept and reported,
// never deleted. Entries added inside an install folder while its tool was running are
// indistinguishable from the tool's output; that window is the documented limit.
const fs = require('node:fs/promises');
const fss = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { createHash, randomBytes } = require('node:crypto');
const { environmentIdentity, hashFile, readBounded, writeAtomic, ownedChain, safeRelative, BYTECODE, NO_BYTECODE, STAGE_ID, ENVIRONMENT_FORMAT, ENGINE_CONTRACT } = require('./mediawell-runtime-environments.cjs');

const STAGE_FORMAT = 'mediawell-runtime-stage/1';
const OWNED_FORMAT = 'mediawell-runtime-stage-owner/1';
const SNAPSHOT_FORMAT = 'mediawell-runtime-install-output/1';
const ALLOWED_HOSTS = Object.freeze(['files.pythonhosted.org']);
// Import names proving each group loads. No model is loaded or executed.
const GROUP_IMPORTS = Object.freeze({
  base: ['fastapi', 'uvicorn', 'httpx', 'pydantic', 'numpy', 'PIL', 'huggingface_hub', 'webvtt'],
  local_search: ['torch', 'torchvision', 'transformers', 'sentence_transformers'],
  local_speech: ['mlx.core', 'parakeet_mlx', 'librosa', 'soundfile'],
  local_generation: ['mlx.core', 'mlx_vlm', 'transformers'],
});
const LIMITS = Object.freeze({ install: 20 * 60_000, health: 3 * 60_000, output: 8192, centralDirectory: 64 * 1024 * 1024, owned: 10 * 60_000, ownedOutput: 256 * 1024 * 1024, toolExit: 10_000 });
const ACTIVE = ['checking', 'downloading', 'measuring', 'installing', 'testing', 'recording'];
const STATES = new Set(['queued', ...ACTIVE, 'verified', 'active', 'paused', 'interrupted', 'failed', 'cancelled', 'retained', 'retired']);
const OUTPUT = ['environment', 'uv-cache'];
const TEMPORARY = /^\..+\.[a-f0-9]{16}\.(?:part|tmp)$/;
const RECORD_TEMPORARY = /^\.(?:progress|environment|install-output)\.json\.[a-f0-9]{16}\.tmp$/;
const MAX_SNAPSHOT = 256 * 1024 * 1024;
const HEALTH = String.raw`
import importlib, importlib.metadata as md, json, re, sys
want = json.loads(sys.stdin.read())
norm = lambda n: re.sub(r'[-_.]+', '-', n).lower()
found = {norm(d.metadata['Name']): d.version for d in md.distributions() if str(getattr(d, '_path', '')).startswith(want['site'])}
problems = {'missing': [], 'mismatched': [], 'extra': sorted(set(found) - set(want['dists'])), 'imports': []}
for name, version in want['dists'].items():
    if name not in found: problems['missing'].append(name)
    elif found[name] != version: problems['mismatched'].append(name)
for module in want['imports']:
    try: importlib.import_module(module)
    except Exception as error: problems['imports'].append(module + ': ' + type(error).__name__)
print(json.dumps({'ok': not any(problems.values()), **problems}))
`;
// Inventory and removal bound to folder descriptors (Node has no openat/unlinkat). Input
// on stdin: the environments folder, the stage id and its recorded [device, inode], the
// recorded identity of every folder that may be entered, and the operation. Run with -I -S
// -B. Directories are opened with O_NOFOLLOW|O_DIRECTORY and compared with their recorded
// identity; a file is removed only when every given check holds for the entry itself.
const OWNED = String.raw`
import hashlib, json, os, stat, sys
req = json.loads(sys.stdin.read())
uid = os.getuid()
READ = os.O_RDONLY | os.O_NOFOLLOW
FOLDER = READ | os.O_DIRECTORY
ident = lambda st: [str(st.st_dev), str(st.st_ino)]
def done(value):
    print(json.dumps(value)); sys.exit(0)
try:
    parent = os.open(req['parent'], os.O_RDONLY | os.O_DIRECTORY)
    stage = os.open(req['id'], FOLDER, dir_fd=parent)
    st = os.fstat(stage)
    if st.st_uid != uid or st.st_mode & 0o022 or ident(st) != req['stage']: done({'ok': False, 'problem': 'stage'})
except OSError:
    done({'ok': False, 'problem': 'stage'})
expected = req.get('dirs', {})
path = [('', stage)]
def folder(rel):
    parts = rel.split('/') if rel else []
    keep = 1
    while keep < len(path) and keep <= len(parts) and path[keep][0] == '/'.join(parts[:keep]): keep += 1
    while len(path) > keep: os.close(path.pop()[1])
    for i in range(len(path) - 1, len(parts)):
        here = '/'.join(parts[:i + 1])
        if here not in expected: raise PermissionError('unrecorded folder')
        fd = os.open(parts[i], FOLDER, dir_fd=path[-1][1])
        st = os.fstat(fd)
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != uid or ident(st) != expected[here]:
            os.close(fd); raise PermissionError('changed folder')
        path.append((here, fd))
    return path[-1][1]
def walk(fd, rel, out, hashing):
    with os.scandir(fd) as entries: names = sorted(e.name for e in entries)
    for name in names:
        child = rel + '/' + name
        st = os.stat(name, dir_fd=fd, follow_symlinks=False)
        row = [child, 'o', *ident(st), st.st_size, str(st.st_mtime_ns), None]
        if stat.S_ISDIR(st.st_mode):
            sub = os.open(name, FOLDER, dir_fd=fd)
            try:
                if ident(os.fstat(sub)) != ident(st): raise PermissionError('replaced')
                row[1] = 'd'; out.append(row)
                walk(sub, child, out, hashing)
            finally: os.close(sub)
            continue
        if stat.S_ISREG(st.st_mode):
            row[1] = 'f'
            if hashing:
                f = os.open(name, READ, dir_fd=fd)
                try:
                    fst = os.fstat(f)
                    if ident(fst) != ident(st) or fst.st_size != st.st_size: raise PermissionError('replaced')
                    h = hashlib.sha256()
                    while True:
                        chunk = os.read(f, 1 << 20)
                        if not chunk: break
                        h.update(chunk)
                    row[6] = h.hexdigest()
                finally: os.close(f)
        out.append(row)
        if len(out) > 2000000: raise OverflowError('too many entries')
def matches(op, st, fd, name):
    kind = op.get('type', 'f')
    if kind == 'f' and not stat.S_ISREG(st.st_mode): return False
    if kind == 'o' and (stat.S_ISREG(st.st_mode) or stat.S_ISDIR(st.st_mode)): return False
    if 'ident' in op and ident(st) != op['ident']: return False
    if 'size' in op and st.st_size != op['size']: return False
    if 'maxSize' in op and st.st_size > op['maxSize']: return False
    if 'mtime' in op and str(st.st_mtime_ns) != op['mtime']: return False
    if op.get('single') and st.st_nlink != 1: return False
    if not any(key in op for key in ('sha256', 'json', 'text')): return True
    keep = 'json' in op or 'text' in op
    if keep and st.st_size > op.get('readLimit', 1 << 26): return False
    f = os.open(name, READ, dir_fd=fd)
    try:
        if ident(os.fstat(f)) != ident(st): return False
        h, data = hashlib.sha256(), bytearray()
        while True:
            chunk = os.read(f, 1 << 20)
            if not chunk: break
            h.update(chunk)
            if keep: data += chunk
    finally: os.close(f)
    if 'sha256' in op and h.hexdigest() != op['sha256']: return False
    if 'text' in op and bytes(data) != op['text'].encode(): return False
    if 'json' in op:
        try: value = json.loads(bytes(data))
        except ValueError: return False
        if not isinstance(value, dict) or value.get('format') not in op['json']['formats'] or value.get('id') != op['json']['id']: return False
    return True
def remove(ops, removed, retained):
    for op in ops:
        rel = op['path']; head, _, name = rel.rpartition('/')
        try:
            fd = folder(head)
            st = os.stat(name, dir_fd=fd, follow_symlinks=False)
        except FileNotFoundError: continue
        except OSError: retained.append(rel); continue
        try:
            if not matches(op, st, fd, name): retained.append(rel); continue
            os.unlink(name, dir_fd=fd); removed.append(rel)
        except FileNotFoundError: continue
        except OSError: retained.append(rel)
def rmdirs(ops, removed, retained):
    for op in sorted(ops, key=lambda o: (-o['path'].count('/'), o['path'])):
        rel = op['path']; head, _, name = rel.rpartition('/')
        try:
            fd = folder(head)
            st = os.stat(name, dir_fd=fd, follow_symlinks=False)
        except FileNotFoundError: continue
        except OSError: retained.append(rel); continue
        if not stat.S_ISDIR(st.st_mode) or ident(st) != op['ident']: retained.append(rel); continue
        try: os.rmdir(name, dir_fd=fd); removed.append(rel)
        except FileNotFoundError: continue
        except OSError: retained.append(rel)
def listing(rel):
    try:
        with os.scandir(folder(rel)) as entries: return sorted(e.name for e in entries)
    except OSError: return None
if req['op'] == 'inventory':
    roots = {}
    for root in req['roots']:
        try:
            out = []
            walk(folder(root), root, out, req.get('hash', False))
            roots[root] = {'entries': out}
        except FileNotFoundError: roots[root] = {'absent': True}
        except (OSError, OverflowError) as error: roots[root] = {'problem': type(error).__name__}
    done({'ok': True, 'roots': roots})
removed, retained = [], []
remove(sorted(req.get('files', []), key=lambda o: o['path']), removed, retained)
rmdirs(req.get('folders', []), removed, retained)
def leftovers():
    out = []
    for name in listing('') or []:
        inner = listing(name) if name in expected else None
        out.extend([name + '/' + child for child in inner] if inner else [name])
    return out
names = listing('') or []
final = req.get('final')
stage_removed = False
if final and set(names) <= {op['path'] for op in final}:
    before = len(removed)
    remove(final, removed, retained)
    if len(removed) - before == len(names):
        while len(path) > 1: os.close(path.pop()[1])
        try:
            st = os.stat(req['id'], dir_fd=parent, follow_symlinks=False)
            if stat.S_ISDIR(st.st_mode) and ident(st) == req['stage']:
                os.rmdir(req['id'], dir_fd=parent); stage_removed = True
        except OSError: pass
remaining = [] if stage_removed else leftovers()
done({'ok': True, 'removed': removed, 'retained': retained, 'remaining': remaining, 'stageRemoved': stage_removed})
`;
const BOOT = "# Generated by MediaWell: adds the sibling site-packages folder as a site directory.\nimport os, site\nsite.addsitedir(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'site-packages'))\n";
const normalise = name => name.replace(/[-_.]+/g, '-').toLowerCase();
const isHash = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const isBytes = n => Number.isSafeInteger(n) && n >= 0;
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isIdent = value => Array.isArray(value) && value.length === 2 && value.every(n => typeof n === 'string' && /^\d{1,20}$/.test(n));
const sameIdent = (a, b) => isIdent(a) && isIdent(b) && a[0] === b[0] && a[1] === b[1];
const WHEEL = /^[A-Za-z0-9_.+-]+\.whl$/;
const requirementsText = record => record.artifacts.map(a => `${a.name}==${a.version} --hash=sha256:${a.sha256}\n`).join('');

// The full persistent shape of a stage record. A parseable record of any other shape is
// damaged: it is listed as unreadable and kept, never acted on.
function validStage(record, id) {
  const optional = (value, check) => value === undefined || value === null || check(value);
  const strings = list => Array.isArray(list) && list.every(item => typeof item === 'string');
  return isObject(record) && record.format === STAGE_FORMAT && record.id === id && isHash(record.planId) && isHash(record.identity)
    && Array.isArray(record.groups) && record.groups.includes('base') && strings(record.groups)
    && Array.isArray(record.artifacts) && record.artifacts.length > 0 && record.artifacts.every(a => isObject(a) && typeof a.name === 'string' && typeof a.version === 'string' && WHEEL.test(a.filename) && isHash(a.sha256) && isBytes(a.downloadBytes) && typeof a.source === 'string' && strings(a.groups) && optional(a.reuse, r => isObject(r) && typeof r.path === 'string'))
    && isObject(record.verified) && Object.entries(record.verified).every(([sha, v]) => isHash(sha) && isObject(v) && isBytes(v.bytes) && optional(v.ident, isIdent))
    && STATES.has(record.state) && typeof record.phase === 'string'
    && isObject(record.layout) && isIdent(record.layout.stage) && isIdent(record.layout.wheels)
    && optional(record.partials, list => strings(list) && list.every(name => TEMPORARY.test(name)))
    && optional(record.process, p => isObject(p) && Number.isSafeInteger(p.pgid) && p.pgid > 1)
    && optional(record.install, i => isObject(i) && /^[a-f0-9]{16}$/.test(i.attempt) && isObject(i.dirs) && Object.keys(i.dirs).every(k => OUTPUT.includes(k)) && Object.values(i.dirs).every(isIdent))
    && optional(record.roles, strings) && optional(record.retained, strings) && optional(record.acknowledged, strings);
}

// [device, inode] of a folder opened without following a link.
async function folderIdentity(folder) {
  const handle = await fs.open(folder, fss.constants.O_RDONLY | fss.constants.O_DIRECTORY | fss.constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isDirectory()) throw new Error('Not a folder.');
    return [String(stat.dev), String(stat.ino)];
  } finally { await handle.close(); }
}

const identOf = stat => [String(stat.dev), String(stat.ino)];

class PreparationStopped extends Error { constructor(kind) { super(kind); this.kind = kind; } }
class PreparationFailed extends Error { constructor(code, detail) { super(detail); this.code = code; } }

// Free bytes available to this user on the volume holding `folder`.
async function freeBytes(folder) {
  const stat = await fs.statfs(folder);
  return { free: Number(stat.bavail) * Number(stat.bsize), blockSize: Number(stat.bsize) };
}

// Production download: the artifact's own HTTPS URL on an allowlisted host, no redirects,
// no credentials. Returns an async iterable of chunks plus the declared length.
async function httpsTransport(url, { signal, allowedHosts = ALLOWED_HOSTS }) {
  const target = new URL(url);
  if (target.protocol !== 'https:' || target.username || target.password || !allowedHosts.includes(target.hostname)) throw new PreparationFailed('source-refused', 'The package source is not an approved pinned location.');
  const response = await fetch(target, { redirect: 'error', signal, headers: { 'Accept-Encoding': 'identity' } });
  if (!response.ok || !response.body) throw new PreparationFailed('download-failed', 'The package server did not provide the file.');
  const declared = response.headers.get('content-length');
  return { length: declared === null ? null : Number(declared), body: response.body };
}

// Exact uncompressed payload of a local wheel from its ZIP central directory (no
// extraction). Names must be relative and normalised.
async function wheelContents(filename) {
  const handle = await fs.open(filename, fss.constants.O_RDONLY | fss.constants.O_NOFOLLOW);
  try {
    const { size } = await handle.stat();
    const read = async (position, length) => {
      if (position < 0 || length < 0 || position + length > size) throw new Error('Truncated archive.');
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      if (bytesRead !== length) throw new Error('Truncated archive.');
      return buffer;
    };
    const tailLength = Math.min(size, 65_557);
    const tail = await read(size - tailLength, tailLength);
    let end = -1;
    for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { end = i; break; }
    if (end < 0) throw new Error('No ZIP directory.');
    let entries = tail.readUInt16LE(end + 10), cdSize = tail.readUInt32LE(end + 12), cdOffset = tail.readUInt32LE(end + 16);
    if (entries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      const locator = end - 20;
      if (locator < 0 || tail.readUInt32LE(locator) !== 0x07064b50) throw new Error('Missing ZIP64 locator.');
      const record = await read(Number(tail.readBigUInt64LE(locator + 8)), 56);
      if (record.readUInt32LE(0) !== 0x06064b50) throw new Error('Invalid ZIP64 directory.');
      entries = Number(record.readBigUInt64LE(32)); cdSize = Number(record.readBigUInt64LE(40)); cdOffset = Number(record.readBigUInt64LE(48));
    }
    if (cdSize > LIMITS.centralDirectory) throw new Error('ZIP directory too large.');
    const cd = await read(cdOffset, cdSize);
    const files = [], dirs = new Set();
    let offset = 0;
    for (let n = 0; n < entries; n++) {
      if (offset + 46 > cd.length || cd.readUInt32LE(offset) !== 0x02014b50) throw new Error('Invalid ZIP entry.');
      let bytes = cd.readUInt32LE(offset + 24);
      const nameLength = cd.readUInt16LE(offset + 28), extraLength = cd.readUInt16LE(offset + 30), commentLength = cd.readUInt16LE(offset + 32);
      const name = cd.toString('utf8', offset + 46, offset + 46 + nameLength);
      if (bytes === 0xffffffff) {
        const extra = cd.subarray(offset + 46 + nameLength, offset + 46 + nameLength + extraLength);
        for (let i = 0; i + 4 <= extra.length;) {
          const id = extra.readUInt16LE(i), length = extra.readUInt16LE(i + 2);
          if (id === 0x0001 && length >= 8) { bytes = Number(extra.readBigUInt64LE(i + 4)); break; }
          i += 4 + length;
        }
      }
      if (!name || name.startsWith('/') || name.includes('\\') || name.includes('\0') || name.split('/').some(part => part === '..' || part === '.')) throw new Error('Unsafe archive entry.');
      const parts = name.split('/');
      for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
      if (name.endsWith('/')) dirs.add(name.slice(0, -1));
      else files.push(bytes);
      offset += 46 + nameLength + extraLength + commentLength;
    }
    return { files, dirs: dirs.size, expandedBytes: files.reduce((a, b) => a + b, 0) };
  } finally { await handle.close(); }
}

// Runs an owned process group with bounded time and output; aborting kills only it.
function runOwned(spawnProcess, executable, args, { env, cwd, input, timeout, signal, started = () => {}, capture = 0 }) {
  return new Promise((resolve, reject) => {
    let child, output = '', settled = false, timer, captured = [], size = 0, overflow = false;
    const finish = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort); error ? reject(error) : resolve(value); };
    const kill = () => { if (child?.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} } };
    const abort = () => { kill(); finish(new PreparationStopped(signal.reason || 'paused')); };
    try { child = spawnProcess(executable, args, { cwd, env, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch { finish(new PreparationFailed('tool-unavailable', 'A bundled runtime tool could not start.')); return; }
    if (child.pid) started(child.pid);
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => { kill(); finish(new PreparationFailed('timeout', 'A preparation step took too long.')); }, timeout);
    const collect = chunk => { output = (output + chunk).slice(-LIMITS.output); };
    // `capture`: the whole standard output up to that many characters (else overflow).
    const whole = chunk => { size += chunk.length; if (size > capture) overflow = true; else captured.push(chunk); };
    child.stdout?.setEncoding('utf8').on('data', capture ? whole : collect);
    child.stderr?.setEncoding('utf8').on('data', collect);
    child.stdin?.on('error', () => {});
    child.stdin?.end(input ?? '');
    child.once('error', () => finish(new PreparationFailed('tool-unavailable', 'A bundled runtime tool could not start.')));
    // The group is killed after the leader exits, so no descendant of this step survives.
    child.once('exit', (code, sig) => { kill(); finish(null, { code, signal: sig, output: capture ? (overflow ? '' : captured.join('')) : output, overflow }); });
  });
}

class RuntimePreparation extends EventEmitter {
  constructor({ environments, python, uv, transport = httpsTransport, spawnProcess = spawn, measureFree = freeBytes, groupImports = GROUP_IMPORTS, allowedHosts = ALLOWED_HOSTS, limits = LIMITS, uid = process.getuid() }) {
    super();
    this.environments = environments;
    this.support = environments.support;
    this.python = python;
    this.uv = uv;
    this.transport = transport;
    this.spawnProcess = spawnProcess;
    this.measureFree = measureFree;
    this.groupImports = groupImports;
    this.allowedHosts = allowedHosts;
    this.limits = { ...LIMITS, ...limits };
    this.uid = uid;
    this.running = new Map();
  }

  folder(id) { return this.environments.stagePath(id); }

  // A new stage for a reviewed plan's package closure. `artifacts` come from the
  // planner's catalogue (never the renderer); `reuse` names a verified owned source file
  // resolved by the trusted inventory, re-verified while it is copied.
  async create({ planId, target, python, groups, artifacts, acknowledged = [] }) {
    if (!isHash(planId) || !Array.isArray(groups) || !groups.includes('base') || !Array.isArray(artifacts) || !artifacts.length) throw new TypeError('Invalid preparation.');
    const names = new Set();
    for (const a of artifacts) {
      if (!a || typeof a.name !== 'string' || names.has(normalise(a.name)) || typeof a.version !== 'string' || !WHEEL.test(a.filename) || !isHash(a.sha256) || !isBytes(a.downloadBytes) || typeof a.source !== 'string') throw new TypeError('Invalid artifact.');
      names.add(normalise(a.name));
    }
    await fs.mkdir(this.environments.stages, { recursive: true, mode: 0o700 });
    if (!await ownedChain(this.support, ['runtime', 'environments'], this.uid)) throw new PreparationFailed('destination-not-private', 'The MediaWell runtime folder is not a private folder.');
    const id = randomBytes(16).toString('hex'), folder = this.folder(id);
    await fs.mkdir(folder, { mode: 0o700 });
    const stage = await folderIdentity(folder);
    await writeExclusive(path.join(folder, 'owned.json'), JSON.stringify({ format: OWNED_FORMAT, id, createdAt: new Date().toISOString() }) + '\n');
    await fs.mkdir(path.join(folder, 'wheels'), { mode: 0o700 });
    const layout = { stage, wheels: await folderIdentity(path.join(folder, 'wheels')) };
    const identity = environmentIdentity({ target, python, artifacts });
    const record = { format: STAGE_FORMAT, id, planId, identity, target, python, engineContract: ENGINE_CONTRACT, groups: [...new Set(groups)].sort(), acknowledged: [...acknowledged].sort(),
      artifacts: artifacts.map(a => ({ name: a.name, version: a.version, filename: a.filename, source: a.source, sha256: a.sha256, downloadBytes: a.downloadBytes, groups: a.groups || [], ...(a.reuse ? { reuse: a.reuse } : {}) })).sort((a, b) => a.filename.localeCompare(b.filename)),
      verified: {}, layout, partials: [], install: null, state: 'queued', phase: 'queued', reason: null, measured: null, createdAt: new Date().toISOString(), updatedAt: null };
    await this.save(record);
    return record;
  }

  async load(id) {
    if (!STAGE_ID.test(id) || !await ownedChain(this.support, ['runtime', 'environments', id], this.uid)) throw new PreparationFailed('not-owned', 'This preparation is not a private MediaWell folder.');
    const owned = JSON.parse(await readBounded(path.join(this.folder(id), 'owned.json'), 4096));
    const record = JSON.parse(await readBounded(path.join(this.folder(id), 'progress.json'), 4 * 1024 * 1024));
    if (owned?.format !== OWNED_FORMAT || owned.id !== id || record?.format !== STAGE_FORMAT || record.id !== id) throw new PreparationFailed('not-owned', 'This preparation record is not one MediaWell created.');
    if (!validStage(record, id)) throw new PreparationFailed('damaged', 'This preparation record is damaged. It was kept and not used.');
    return record;
  }

  async save(record) {
    record.updatedAt = new Date().toISOString();
    await writeAtomic(path.join(this.folder(record.id), 'progress.json'), JSON.stringify(record, null, 1) + '\n');
    this.emit('progress', publicProgress(record));
    return record;
  }

  // Every stage: its id and progress record, or its problem. Read-only.
  async list() {
    let names = [];
    try { names = await fs.readdir(this.environments.stages); } catch { return []; }
    const out = [];
    for (const id of names.filter(n => STAGE_ID.test(n)).sort()) {
      try { out.push(await this.load(id)); } catch { out.push({ id, state: 'unreadable' }); }
    }
    return out;
  }

  // After a crash: a stage left in an active phase without a live job is interrupted.
  async recoverInterrupted() {
    for (const record of await this.list()) {
      if (record.format !== STAGE_FORMAT || this.running.has(record.id)) continue;
      if (ACTIVE.includes(record.state) || record.state === 'queued' && record.phase !== 'queued') {
        record.state = 'interrupted'; record.reason = 'MediaWell stopped while this preparation was running.';
        await this.save(record).catch(() => {});
      }
    }
  }

  // Drives one stage until verified, paused, cancelled, interrupted or failed. One run per
  // stage; a second call returns the same promise.
  run(id) {
    if (this.running.has(id)) return this.running.get(id).promise;
    const controller = new AbortController();
    const job = { controller, promise: null };
    job.promise = this.drive(id, controller.signal).finally(() => this.running.delete(id));
    this.running.set(id, job);
    return job.promise;
  }

  pause(id) { this.running.get(id)?.controller.abort('paused'); }

  async cancel(id) {
    const job = this.running.get(id);
    if (job) { job.controller.abort('cancelled'); await job.promise.catch(() => {}); }
    const record = await this.load(id);
    if (record.state === 'verified' || record.state === 'active') throw new PreparationFailed('verified', 'A prepared runtime is removed only after another one is active.');
    record.state = 'cancelled'; record.phase = 'cancelled'; record.reason = null;
    await this.save(record);
    return this.discard(id);
  }

  async drive(id, signal) {
    let record = await this.load(id);
    if (['verified', 'cancelled', 'active', 'retired'].includes(record.state)) return publicProgress(record);
    const step = async (phase, work) => {
      if (signal.aborted) throw new PreparationStopped(signal.reason);
      record.state = phase; record.phase = phase; record.reason = null;
      await this.save(record);
      await work();
    };
    try {
      await step('checking', () => this.check(record));
      await step('downloading', () => this.download(record, signal));
      await step('measuring', () => this.measure(record));
      await step('installing', () => this.install(record, signal));
      await step('testing', () => this.health(record, signal));
      await step('recording', () => this.recordEnvironment(record));
      record.state = 'verified'; record.phase = 'verified'; record.reason = null;
      await this.save(record);
    } catch (error) {
      if (error instanceof PreparationStopped) {
        record.state = error.kind === 'cancelled' ? 'cancelled' : 'paused';
        record.reason = null;
      } else if (error instanceof PreparationFailed && ['disk-insufficient', 'download-failed', 'timeout', 'previous-process'].includes(error.code)) {
        record.state = 'interrupted'; record.code = error.code; record.reason = error.message;
      } else {
        record.state = 'failed'; record.code = error instanceof PreparationFailed ? error.code : 'unexpected'; record.reason = error instanceof PreparationFailed ? error.message : 'Preparation stopped unexpectedly. The current runtime was kept.';
      }
      // The install phase restarts from scratch: its recorded output never survives a stop
      // (anything it cannot prove is moved aside by the next check).
      if (['installing', 'testing', 'recording'].includes(record.phase) && record.code !== 'previous-process') await this.disposeInstallOutput(record).catch(() => {});
      await this.save(record).catch(() => {});
    }
    return publicProgress(record);
  }

  // The stage and its wheels folder must still be the real folders created for it. Checked
  // before the folder is read or written; removal does not depend on it (see OWNED).
  async requireLayout(record) {
    const folder = this.folder(record.id);
    for (const [name, expected] of [['', record.layout.stage], ['wheels', record.layout.wheels]]) {
      const stat = await fs.lstat(name ? path.join(folder, name) : folder, { bigint: true }).catch(() => null);
      if (!stat || !stat.isDirectory() || !sameIdent(identOf(stat), expected)) throw new PreparationFailed('stage-changed', 'The preparation folder was changed or replaced. It was kept and nothing was installed.');
    }
  }

  // Retained wheels must still be the exact verified bytes. Recorded partial downloads,
  // and install output proven by its snapshot, are removed; install output that cannot
  // be proven is moved aside and kept.
  async check(record) {
    const folder = this.folder(record.id), wheels = path.join(folder, 'wheels');
    await this.requireLayout(record);
    // After a crash, an install or import check started by the earlier run may still be
    // writing this folder (its group was detached). Nothing is rebuilt until it is gone.
    if (record.process?.pgid) {
      if (groupAlive(record.process.pgid)) throw new PreparationFailed('previous-process', 'An earlier preparation step is still finishing. Resume again in a moment.');
      record.process = null;
    }
    for (const name of await fs.readdir(wheels)) {
      // A partial download is never installed (not a .whl name); recorded ones are removed below.
      if (TEMPORARY.test(name)) continue;
      const artifact = record.artifacts.find(a => a.filename === name);
      if (!artifact) throw new PreparationFailed('unexpected-file', 'The preparation folder contains a file MediaWell did not download. It was kept.');
      const actual = await hashFile(path.join(wheels, name)).catch(() => null);
      if (!actual || actual.nlink !== 1 || actual.bytes !== artifact.downloadBytes || actual.sha256 !== artifact.sha256) {
        delete record.verified[artifact.sha256];
        throw new PreparationFailed('changed-artifact', 'A downloaded package changed after it was verified. It was kept and nothing was installed.');
      }
      // Usable because its bytes match; removable later only if it is the file written here.
      const known = record.verified[artifact.sha256];
      record.verified[artifact.sha256] = { bytes: actual.bytes, ...(known?.source ? { source: known.source } : {}), ...(sameIdent(known?.ident, actual.ident) ? { ident: actual.ident } : {}) };
    }
    for (const sha of Object.keys(record.verified)) if (!record.artifacts.some(a => a.sha256 === sha && fss.existsSync(path.join(wheels, a.filename)))) delete record.verified[sha];
    await this.disposeInstallOutput(record, { partials: true });
    await this.setAside(record);
  }

  // Anything still at an install-output name could not be proven to be this module's
  // output: it is renamed within the stage (never followed, never deleted) and reported.
  async setAside(record) {
    const folder = this.folder(record.id);
    let moved = false;
    for (const name of [...OUTPUT, 'requirements.txt', 'environment.json', 'install-output.json']) {
      if (!await fs.lstat(path.join(folder, name)).catch(() => null)) continue;
      const kept = `retained-${name.replace(/\W+/g, '-')}-${randomBytes(8).toString('hex')}`;
      await fs.rename(path.join(folder, name), path.join(folder, kept));
      record.retained = [...(record.retained || []), kept].slice(-50);
      moved = true;
    }
    if (moved) await this.save(record);
  }

  async download(record, signal) {
    const wheels = path.join(this.folder(record.id), 'wheels');
    for (const artifact of record.artifacts) {
      if (record.verified[artifact.sha256]) continue;
      if (signal.aborted) throw new PreparationStopped(signal.reason);
      const remaining = record.artifacts.filter(a => !record.verified[a.sha256]).reduce((n, a) => n + a.downloadBytes, 0);
      const { free } = await this.measureFree(wheels);
      if (free < remaining) throw new PreparationFailed('disk-insufficient', `There is not enough free space for the remaining ${remaining} bytes of packages.`);
      // The partial's name is recorded before it exists, so a crash leaves a removable file.
      const name = `.${artifact.filename}.${randomBytes(8).toString('hex')}.part`, partial = path.join(wheels, name);
      record.partials = [...(record.partials || []), name];
      await this.save(record);
      await this.requireLayout(record);
      let ident = null;
      const created = value => { ident = value; };
      try {
        await (artifact.reuse ? this.copyVerified(artifact, partial, created) : this.fetchVerified(artifact, partial, signal, created));
        // A hard link never replaces an existing file; the partial name is then removed.
        await fs.link(partial, path.join(wheels, artifact.filename));
      } finally {
        // Only the file written here, checked and removed in one uninterrupted turn.
        try { if (ident && sameIdent(identOf(fss.lstatSync(partial, { bigint: true })), ident)) fss.unlinkSync(partial); } catch { /* Already gone. */ }
      }
      record.partials = record.partials.filter(n => n !== name);
      record.verified[artifact.sha256] = { bytes: artifact.downloadBytes, source: artifact.reuse ? 'reused' : 'downloaded', ident };
      await this.save(record);
    }
  }

  async fetchVerified(artifact, partial, signal, created = () => {}) {
    let source;
    try { source = await this.transport(artifact.source, { signal, allowedHosts: this.allowedHosts }); }
    catch (error) {
      if (signal.aborted) throw new PreparationStopped(signal.reason);
      throw error instanceof PreparationFailed ? error : new PreparationFailed('download-failed', 'A package download failed. Check the connection and resume.');
    }
    if (source.length !== null && source.length !== artifact.downloadBytes) throw new PreparationFailed('artifact-mismatch', 'The package server offered a file of the wrong length. Nothing was installed.');
    const hash = createHash('sha256');
    let bytes = 0;
    const handle = await fs.open(partial, 'wx', 0o600);
    try {
      created(identOf(await handle.stat({ bigint: true })));
      for await (const chunk of source.body) {
        if (signal.aborted) throw new PreparationStopped(signal.reason);
        bytes += chunk.length;
        if (bytes > artifact.downloadBytes) throw new PreparationFailed('artifact-mismatch', 'A package download was longer than its pinned length. Nothing was installed.');
        hash.update(chunk);
        await handle.write(chunk);
      }
      await handle.sync();
    } catch (error) {
      if (signal.aborted) throw new PreparationStopped(signal.reason);
      throw error instanceof PreparationFailed || error instanceof PreparationStopped ? error : new PreparationFailed('download-failed', 'A package download was interrupted. Resume to continue.');
    } finally { await handle.close(); }
    if (bytes !== artifact.downloadBytes) throw new PreparationFailed('download-failed', 'A package download ended early. Resume to download it again.');
    if (hash.digest('hex') !== artifact.sha256) throw new PreparationFailed('artifact-mismatch', 'A downloaded package did not match its pinned hash. Nothing was installed.');
  }

  // Copies a verified owned wheel (resolved by the trusted inventory), hashing what is
  // actually read; the source is never moved, changed or executed.
  async copyVerified(artifact, partial, created = () => {}) {
    const source = artifact.reuse?.path;
    if (typeof source !== 'string' || !path.isAbsolute(source)) throw new PreparationFailed('reuse-refused', 'A reused package source is not available.');
    const input = await fs.open(source, fss.constants.O_RDONLY | fss.constants.O_NOFOLLOW).catch(() => null);
    if (!input) throw new PreparationFailed('reuse-changed', 'A reused package is no longer available. Check again to plan its download.');
    const output = await fs.open(partial, 'wx', 0o600).catch(async error => { await input.close(); throw error; });
    const hash = createHash('sha256');
    let bytes = 0;
    try {
      created(identOf(await output.stat({ bigint: true })));
      const stat = await input.stat();
      if (!stat.isFile() || stat.size !== artifact.downloadBytes) throw new PreparationFailed('reuse-changed', 'A reused package changed. Check again to plan its download.');
      for await (const chunk of input.createReadStream({ autoClose: false })) {
        bytes += chunk.length;
        if (bytes > artifact.downloadBytes) break;
        hash.update(chunk);
        await output.write(chunk);
      }
      await output.sync();
    } finally { await input.close(); await output.close(); }
    if (bytes !== artifact.downloadBytes || hash.digest('hex') !== artifact.sha256) throw new PreparationFailed('reuse-changed', 'A reused package changed. Check again to plan its download.');
  }

  // Exact expanded payload from each verified wheel's directory, and a conservative peak:
  // every file and folder rounded up to the volume's block size, counted twice (uv's
  // per-install cache plus the installed copy). Installer-added metadata is not measured.
  async measure(record) {
    const wheels = path.join(this.folder(record.id), 'wheels');
    const { free, blockSize } = await this.measureFree(wheels);
    let expanded = 0, allocation = 0, files = 0;
    for (const artifact of record.artifacts) {
      let contents;
      try { contents = await wheelContents(path.join(wheels, artifact.filename)); }
      catch { throw new PreparationFailed('artifact-unreadable', 'A verified package archive could not be read. Nothing was installed.'); }
      expanded += contents.expandedBytes;
      files += contents.files.length;
      allocation += contents.files.reduce((n, size) => n + Math.ceil(Math.max(size, 1) / blockSize) * blockSize, 0) + contents.dirs * blockSize;
    }
    const peak = 2 * allocation;
    record.measured = { expandedBytes: { exact: expanded, scope: 'uncompressed wheel payload' }, files, blockSize, allocationBytes: { conservativeBound: allocation, scope: 'payload files and folders rounded to whole blocks' },
      peakBytes: { conservativeBound: peak, scope: 'install cache plus installed copy; wheel archives already on disk' }, unmeasured: ['installer-written metadata', 'filesystem metadata beyond one block per entry'], freeBytes: free, measuredAt: new Date().toISOString() };
    if (free < peak) throw new PreparationFailed('disk-insufficient', `Installing needs up to ${peak} more bytes; ${free} are free. Free some space and resume.`);
  }

  // One install attempt into folders created here (exclusively, so an earlier folder is
  // never adopted). When its tool group is gone, everything in them is recorded as that
  // attempt's output; only those recorded entries are ever removed.
  async install(record, signal) {
    const folder = this.folder(record.id), environment = path.join(folder, 'environment'), cache = path.join(folder, 'uv-cache');
    const fresh = async target => {
      try { await fs.mkdir(target, { mode: 0o700 }); }
      catch (error) { if (error.code === 'EEXIST') throw new PreparationFailed('unexpected-file', 'The preparation folder contains files MediaWell did not create. They were kept and nothing was installed.'); throw error; }
      return folderIdentity(target);
    };
    const dirs = { environment: await fresh(environment) };
    dirs['uv-cache'] = await fresh(cache);
    record.install = { attempt: randomBytes(8).toString('hex'), dirs, startedAt: new Date().toISOString() };
    await this.save(record);
    await fs.mkdir(path.join(environment, 'boot'), { mode: 0o700 });
    await writeExclusive(path.join(environment, 'boot/sitecustomize.py'), BOOT);
    const requirements = path.join(folder, 'requirements.txt');
    await writeExclusive(requirements, requirementsText(record));
    const site = path.join(environment, 'site-packages');
    let result;
    try {
      result = await runOwned(this.spawnProcess, this.uv, ['pip', 'install', '--target', site, '--python', this.python, '--offline', '--no-index', '--find-links', path.join(folder, 'wheels'),
        '--require-hashes', '--only-binary', ':all:', '--link-mode', 'copy', '-r', requirements], { cwd: folder, env: this.toolEnvironment(folder), timeout: this.limits.install, signal, started: pgid => this.track(record, pgid) });
    } finally { await this.recordInstallOutput(record); }
    if (result.code !== 0) throw new PreparationFailed('install-failed', 'The verified packages could not be installed offline. The current runtime was kept.');
    // Console scripts record an absolute interpreter path; the engine never uses them. The
    // per-install cache goes too. Both only as recorded by this attempt.
    const snapshot = await this.readSnapshot(record);
    if (!snapshot) throw new PreparationFailed('unexpected-file', 'The installed files could not be recorded. They were kept and not used.');
    const within = (rel, root) => rel === root || rel.startsWith(root + '/');
    const scripts = 'environment/site-packages/bin';
    const drop = snapshot.entries.filter(([rel]) => within(rel, scripts) || within(rel, 'uv-cache'));
    const outcome = await this.dispose(record, { ...this.entryOperations(drop, { 'uv-cache': snapshot.dirs['uv-cache'] }), dirs: this.snapshotDirs(snapshot) });
    const gone = new Set(outcome.removed);
    snapshot.entries = snapshot.entries.filter(([rel]) => !gone.has(rel));
    if (gone.has('uv-cache')) delete snapshot.dirs['uv-cache'];
    await writeAtomic(path.join(folder, 'install-output.json'), JSON.stringify(snapshot) + '\n');
    if (snapshot.entries.some(([rel]) => within(rel, scripts))) throw new PreparationFailed('unexpected-file', 'The installed files changed while they were being prepared. They were kept and not used.');
  }

  // After an install attempt: once its tool group is proven gone, record every entry in
  // its folders. Without that proof nothing is recorded (and so nothing is removed).
  async recordInstallOutput(record) {
    if (!record.install || !await this.settled(record)) return;
    const found = await this.ownedTool(record, { op: 'inventory', roots: OUTPUT, dirs: { ...record.install.dirs } }).catch(() => null);
    if (!found?.ok || OUTPUT.some(root => !found.roots[root]?.entries)) return;
    const entries = OUTPUT.flatMap(root => found.roots[root].entries);
    await writeAtomic(path.join(this.folder(record.id), 'install-output.json'), JSON.stringify({ format: SNAPSHOT_FORMAT, id: record.id, attempt: record.install.attempt, dirs: record.install.dirs, entries }) + '\n');
  }

  // Whether the recorded tool group is gone (waiting briefly after it was killed).
  async settled(record) {
    const pgid = record.process?.pgid;
    if (pgid) {
      const deadline = Date.now() + this.limits.toolExit;
      while (groupAlive(pgid)) {
        if (Date.now() > deadline) return false;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
    await this.track(record, null);
    return true;
  }

  // This attempt's install-output record, or null when absent, damaged or another attempt's.
  async readSnapshot(record) {
    if (!record.install) return null;
    let snapshot;
    try { snapshot = JSON.parse(await readBounded(path.join(this.folder(record.id), 'install-output.json'), MAX_SNAPSHOT)); } catch { return null; }
    const row = e => Array.isArray(e) && e.length === 7 && safeRelative(e[0]) && OUTPUT.some(root => e[0].startsWith(root + '/')) && ['d', 'f', 'o'].includes(e[1]) && isIdent([e[2], e[3]]) && isBytes(e[4]) && typeof e[5] === 'string' && /^\d{1,24}$/.test(e[5]) && (e[6] === null || isHash(e[6]));
    if (!isObject(snapshot) || snapshot.format !== SNAPSHOT_FORMAT || snapshot.id !== record.id || snapshot.attempt !== record.install.attempt || !isObject(snapshot.dirs)
      || !Object.entries(snapshot.dirs).every(([k, v]) => OUTPUT.includes(k) && sameIdent(v, record.install.dirs[k])) || !Array.isArray(snapshot.entries) || !snapshot.entries.every(row)) return null;
    return snapshot;
  }

  snapshotDirs(snapshot) {
    return { ...snapshot.dirs, ...Object.fromEntries(snapshot.entries.filter(e => e[1] === 'd').map(e => [e[0], [e[2], e[3]]])) };
  }

  // Removal operations for recorded entries: each must still be the same entry, unchanged.
  entryOperations(entries, roots = {}) {
    return {
      files: entries.filter(e => e[1] !== 'd').map(([rel, type, dev, ino, size, mtime]) => ({ path: rel, type, ident: [dev, ino], size, mtime })),
      folders: [...entries.filter(e => e[1] === 'd').map(([rel, , dev, ino]) => ({ path: rel, ident: [dev, ino] })), ...Object.entries(roots).filter(([, v]) => v).map(([rel, ident]) => ({ path: rel, ident }))],
    };
  }

  // Removes what this module provably wrote outside the wheels: an install attempt's
  // recorded output, the requirements file with exactly the reviewed text, its own receipt
  // and records of the attempt, and (with `partials`) recorded partial downloads.
  async disposeInstallOutput(record, { partials = false } = {}) {
    if (!await this.settled(record)) return null;
    const snapshot = await this.readSnapshot(record);
    const plan = snapshot ? this.entryOperations(snapshot.entries, snapshot.dirs) : { files: [], folders: [] };
    plan.files.push(...this.recordOperations(record));
    if (partials) plan.files.push(...this.partialOperations(record));
    const outcome = await this.dispose(record, { ...plan, dirs: { wheels: record.layout.wheels, ...(snapshot ? this.snapshotDirs(snapshot) : {}) } });
    const gone = new Set(outcome.removed);
    if (partials) record.partials = (record.partials || []).filter(name => !gone.has('wheels/' + name) && fss.existsSync(path.join(this.folder(record.id), 'wheels', name)));
    record.install = null;
    await this.save(record);
    return outcome;
  }

  recordOperations(record) {
    return [
      { path: 'requirements.txt', type: 'f', single: true, text: requirementsText(record) },
      { path: 'environment.json', type: 'f', single: true, json: { formats: [ENVIRONMENT_FORMAT], id: record.id } },
      { path: 'install-output.json', type: 'f', single: true, readLimit: MAX_SNAPSHOT, json: { formats: [SNAPSHOT_FORMAT], id: record.id } },
    ];
  }

  partialOperations(record) {
    const largest = Math.max(...record.artifacts.map(a => a.downloadBytes));
    return (record.partials || []).map(name => ({ path: 'wheels/' + name, type: 'f', single: true, maxSize: largest }));
  }

  // Runs OWNED against this stage. Throws when the helper cannot run or answer.
  async ownedTool(record, request) {
    const result = await runOwned(this.spawnProcess, this.python, ['-I', '-S', '-B', '-c', OWNED], {
      cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'en_GB.UTF-8', ...NO_BYTECODE }, timeout: this.limits.owned, capture: this.limits.ownedOutput,
      input: JSON.stringify({ parent: this.environments.stages, id: record.id, stage: record.layout.stage, ...request }) });
    let answer = null;
    try { answer = JSON.parse(result.output.trim().split('\n').at(-1)); } catch {}
    if (result.code !== 0 || result.overflow || !isObject(answer)) throw new PreparationFailed('cleanup-failed', 'MediaWell could not check the preparation folder. Everything in it was kept.');
    return answer;
  }

  async dispose(record, { files = [], folders = [], dirs = {}, final = null }) {
    const answer = await this.ownedTool(record, { op: 'dispose', files, folders, dirs, ...(final ? { final } : {}) });
    if (!answer.ok) return { removed: [], retained: ['.'], remaining: ['.'], stageRemoved: false };
    return answer;
  }

  async health(record, signal) {
    const folder = this.folder(record.id), environment = path.join(folder, 'environment');
    const imports = [...new Set(record.groups.flatMap(group => this.groupImports[group] || []))];
    const want = { site: path.join(environment, 'site-packages'), dists: Object.fromEntries(record.artifacts.map(a => [normalise(a.name), a.version])), imports };
    const result = await runOwned(this.spawnProcess, this.python, ['-s', '-B', '-c', HEALTH], { cwd: folder, env: { ...this.toolEnvironment(folder), ...NO_BYTECODE, PYTHONPATH: path.join(environment, 'boot') }, input: JSON.stringify(want), timeout: this.limits.health, signal, started: pgid => this.track(record, pgid) });
    if (!await this.settled(record)) throw new PreparationFailed('previous-process', 'The import check is still finishing. Resume again in a moment.');
    let report = null;
    try { report = JSON.parse(result.output.trim().split('\n').at(-1)); } catch {}
    record.health = report && typeof report === 'object' ? { ok: report.ok === true, missing: report.missing, mismatched: report.mismatched, extra: report.extra, imports: report.imports, checkedAt: new Date().toISOString() } : { ok: false };
    if (result.code !== 0 || report?.ok !== true) throw new PreparationFailed('health-failed', 'The prepared packages did not pass their import check. The current runtime was kept.');
  }

  // The receipt hashes exactly the entries the install attempt recorded, read through the
  // same descriptors: an added, replaced or changed entry stops recording. Every regular
  // file is recorded, bytecode included, so nothing executable is left unverified.
  async recordEnvironment(record) {
    const folder = this.folder(record.id);
    const snapshot = await this.readSnapshot(record);
    const found = snapshot && await this.ownedTool(record, { op: 'inventory', roots: ['environment'], hash: true, dirs: { environment: snapshot.dirs.environment } });
    const entries = found?.ok ? found.roots.environment?.entries : null;
    // A folder's own size and time change when its recorded entries are removed; its
    // contents are compared entry by entry instead.
    const key = e => (e[1] === 'd' ? e.slice(0, 4) : e.slice(0, 6)).join('\0');
    const expected = snapshot?.entries.filter(e => e[0].startsWith('environment/')).map(key).sort().join('\n');
    if (!entries || entries.map(key).sort().join('\n') !== expected) throw new PreparationFailed('unexpected-file', 'The prepared environment changed after installation. It was kept and not used.');
    if (entries.some(e => e[1] === 'o')) throw new PreparationFailed('unexpected-file', 'The prepared environment contains a link or special file. It was kept and not used.');
    const files = {};
    for (const [rel, type, , , bytes, , sha256] of entries) if (type === 'f') files[rel.slice('environment/'.length)] = { sha256, bytes };
    const regularBytes = Object.values(files).reduce((n, f) => n + f.bytes, 0);
    record.installed = { regularBytes: { exact: regularBytes, scope: 'environment regular files' }, files: Object.keys(files).length, bytecode: Object.keys(files).filter(BYTECODE).length };
    await writeAtomic(path.join(folder, 'environment.json'), JSON.stringify({ format: ENVIRONMENT_FORMAT, id: record.id, identity: record.identity, target: record.target, python: record.python, engineContract: record.engineContract,
      groups: record.groups, artifacts: record.artifacts.map(a => ({ name: a.name, version: a.version, sha256: a.sha256 })), regularBytes, files, health: record.health, verifiedAt: new Date().toISOString() }) + '\n');
  }

  // The tool group a step started, saved so a later run can tell whether it outlived a crash.
  async track(record, pgid) {
    record.process = pgid ? { pgid, startedAt: new Date().toISOString() } : null;
    await this.save(record).catch(() => {});
  }

  toolEnvironment(folder) {
    return { HOME: folder, TMPDIR: process.env.TMPDIR || '/tmp', PATH: '/usr/bin:/bin', LANG: 'en_GB.UTF-8',
      UV_CACHE_DIR: path.join(folder, 'uv-cache'), UV_NO_CONFIG: '1', UV_PYTHON_DOWNLOADS: 'never', UV_NO_PROGRESS: '1', UV_OFFLINE: '1',
      PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1', HF_HUB_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1' };
  }

  // Removes only what this module provably wrote (see Ownership above): each wheel it
  // wrote that is still that file with its pinned bytes, recorded partial downloads,
  // recorded install output, and its own records; then the folder once nothing else is
  // left. Anything else (a replaced folder or link, a changed or foreign entry) is kept
  // and the folder stays; returns what was kept.
  async discard(id) {
    const folder = this.folder(id);
    const record = await this.load(id);
    if (['verified', 'active'].includes(record.state)) throw new PreparationFailed('verified', 'A prepared runtime is removed only after another one is active.');
    if (record.process?.pgid && groupAlive(record.process.pgid)) throw new PreparationFailed('previous-process', 'An earlier preparation step is still finishing. Try again in a moment.');
    const snapshot = await this.readSnapshot(record);
    const plan = snapshot ? this.entryOperations(snapshot.entries, snapshot.dirs) : { files: [], folders: [] };
    for (const artifact of record.artifacts) {
      const ident = record.verified[artifact.sha256]?.ident;
      if (ident) plan.files.push({ path: 'wheels/' + artifact.filename, type: 'f', single: true, ident, size: artifact.downloadBytes, sha256: artifact.sha256 });
    }
    plan.files.push(...this.partialOperations(record), ...this.recordOperations(record));
    for (const name of await fs.readdir(folder).catch(() => [])) if (RECORD_TEMPORARY.test(name)) plan.files.push({ path: name, type: 'f', single: true, readLimit: MAX_SNAPSHOT, json: { formats: [STAGE_FORMAT, ENVIRONMENT_FORMAT, SNAPSHOT_FORMAT], id } });
    plan.folders.push({ path: 'wheels', ident: record.layout.wheels });
    const final = [
      { path: 'progress.json', type: 'f', single: true, readLimit: 4 * 1024 * 1024, json: { formats: [STAGE_FORMAT], id } },
      { path: 'owned.json', type: 'f', single: true, readLimit: 4096, json: { formats: [OWNED_FORMAT], id } },
    ];
    const outcome = await this.dispose(record, { ...plan, dirs: { wheels: record.layout.wheels, ...(snapshot ? this.snapshotDirs(snapshot) : {}) }, final });
    if (outcome.stageRemoved) {
      this.emit('progress', { id, state: 'removed' });
      return { removed: true, retained: [] };
    }
    const kept = outcome.remaining.filter(name => !['progress.json', 'owned.json'].includes(name));
    record.state = 'retained'; record.reason = 'MediaWell kept files it did not create or that changed.'; record.retained = (kept.length ? kept : ['.']).slice(0, 50);
    record.partials = (record.partials || []).filter(name => outcome.retained.includes('wheels/' + name));
    await this.save(record);
    return { removed: false, retained: record.retained };
  }
}

// Whether a process group may still exist: no such group (ESRCH) is the only proof it is gone.
function groupAlive(pgid) {
  try { process.kill(-pgid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

async function writeExclusive(filename, text) {
  const handle = await fs.open(filename, 'wx', 0o600);
  try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
}

// Path-free progress for the renderer and CLI.
function publicProgress(record) {
  const total = record.artifacts?.reduce((n, a) => n + a.downloadBytes, 0) ?? null;
  const done = record.artifacts?.filter(a => record.verified?.[a.sha256]).reduce((n, a) => n + a.downloadBytes, 0) ?? null;
  return { job: record.id, state: record.state, phase: record.phase, code: record.code ?? null, reason: record.reason ?? null, groups: record.groups ?? [], planId: record.planId ?? null, identity: record.identity ?? null,
    packages: { total: record.artifacts?.length ?? 0, verified: record.artifacts?.filter(a => record.verified?.[a.sha256]).length ?? 0, bytes: total, verifiedBytes: done },
    components: (record.artifacts || []).map(a => ({ name: a.name, version: a.version, bytes: a.downloadBytes, state: record.verified?.[a.sha256] ? 'verified' : 'missing', source: record.verified?.[a.sha256]?.source ?? null })),
    measured: record.measured ?? null, installed: record.installed ?? null, health: record.health ? { ok: record.health.ok } : null, retained: record.retained ?? [], updatedAt: record.updatedAt ?? null };
}

module.exports = { RuntimePreparation, PreparationFailed, PreparationStopped, wheelContents, httpsTransport, publicProgress, freeBytes, GROUP_IMPORTS, ALLOWED_HOSTS, STAGE_FORMAT };
