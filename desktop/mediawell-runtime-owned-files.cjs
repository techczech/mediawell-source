'use strict';
// Owned stage files for mediawell-runtime-preparation.cjs: every write, inventory and
// removal inside a staged package folder (<support>/runtime/environments/<id>/), and the
// bounded runner for the process groups preparation starts. Internal; not a public API.
//
// Node has no openat/renameat/unlinkat, so a path-based check always leaves a window in
// which a same-user process can replace the stage folder or one of its ancestors by a
// link (or another folder) and redirect the next write. OWNED (below; run by the bundled
// Python with -I -S -B) instead opens the support folder (itself not a link), then
// runtime/ and environments/ without following a link, each a private folder of this
// user, then the stage, and compares the stage's [device, inode] with the identity
// recorded when it was created. The whole request then runs through those descriptors;
// every folder entered inside the stage is opened the same way and compared with its
// recorded identity. A replaced or linked stage, ancestor or folder fails the request
// ('stage-changed') before anything is written. Each request opens and checks the chain
// again: between requests, the recorded identity (never the name) is what binds.
//
//   write      exclusive create; atomic replace (exclusive temporary, fsync, rename in the
//              same folder, folder fsync), where an existing target must still match its
//              expected record; folder creation; hard link of a written partial download
//              to its final name; rename aside within one folder
//   inventory  every entry [rel, type, device, inode, size, mtime, sha256?] of given roots
//   dispose    removal of entries still exactly as recorded, then (`final`) the stage
//   exec       start the install tool with the stage as its working folder, set through
//              the checked descriptor, so its relative paths resolve inside the recorded
//              stage even when the stage's name is replaced while it runs
//
// Limits (same user only; another user cannot write these private folders): inside the
// recorded stage, a process that swaps an entry between the helper's check and its
// rename or unlink can still have that entry renamed or removed, never one outside it.
// The install tool itself follows links it meets inside the stage. Reads (records,
// wheel hashes, the import check) stay path-based behind the same ownership checks.
//
// RECORD (below) does the same for the files RuntimeEnvironments writes directly under
// <support>/runtime: the activation record and an earlier full environment's boot file.
// See writeOwnedFile.
//
// This module requires no other MediaWell module (environments.cjs requires it).
const { spawn } = require('node:child_process');

// Engine processes (and their supervisor/worker children, which inherit it) look for
// bytecode caches only under this prefix, where none can exist. Re-exported by
// mediawell-runtime-environments.cjs.
const NO_BYTECODE = Object.freeze({ PYTHONDONTWRITEBYTECODE: '1', PYTHONPYCACHEPREFIX: '/dev/null' });

class PreparationStopped extends Error { constructor(kind) { super(kind); this.kind = kind; } }
class PreparationFailed extends Error { constructor(code, detail) { super(detail); this.code = code; } }
const changedStage = () => new PreparationFailed('stage-changed', 'The preparation folder was changed or replaced. It was kept and nothing was installed.');
const foreignFiles = () => new PreparationFailed('unexpected-file', 'The preparation folder contains files MultiWell did not create. They were kept and nothing was installed.');
// Helper exit codes for `exec`, distinct from the install tool's own (0-2).
const REFUSED = 86, NO_TOOL = 87;
const OUTPUT_TAIL = 8192;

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
    const collect = chunk => { output = (output + chunk).slice(-OUTPUT_TAIL); };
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

// Input on stdin: the support folder and the parts below it, the stage id and its recorded
// [device, inode], the recorded identity of every folder that may be entered, and the
// operation. Directories are opened with O_NOFOLLOW|O_DIRECTORY and compared with their
// recorded identity; a file is removed only when every given check holds for the entry.
const OWNED = String.raw`
import hashlib, json, os, stat, sys
req = json.loads(sys.stdin.read())
uid = os.getuid()
READ = os.O_RDONLY | os.O_NOFOLLOW
FOLDER = READ | os.O_DIRECTORY
REFUSED, NO_TOOL = 86, 87
ident = lambda st: [str(st.st_dev), str(st.st_ino)]
private = lambda st: stat.S_ISDIR(st.st_mode) and st.st_uid == uid and not st.st_mode & 0o022
def done(value, code=0):
    print(json.dumps(value)); sys.stdout.flush(); sys.exit(code)
try:
    parent = os.open(req['base'], FOLDER)
    if not private(os.fstat(parent)): raise PermissionError('base')
    for part in req['parts']:
        child = os.open(part, FOLDER, dir_fd=parent); os.close(parent); parent = child
        if not private(os.fstat(parent)): raise PermissionError('ancestor')
    if req['op'] == 'create-stage': os.mkdir(req['id'], 0o700, dir_fd=parent)
    stage = os.open(req['id'], FOLDER, dir_fd=parent)
    st = os.fstat(stage)
    if not private(st) or (req['op'] != 'create-stage' and ident(st) != req['stage']): raise PermissionError('stage')
except OSError:
    done({'ok': False, 'problem': 'stage'}, REFUSED if req['op'] == 'exec' else 0)
if req['op'] == 'exec':
    os.fchdir(stage)
    try: os.execv(req['executable'], [req['executable'], *req['args']])
    except OSError: done({'ok': False, 'problem': 'tool'}, NO_TOOL)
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
def create(fd, name, text):
    f = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
    try:
        view = memoryview(text.encode())
        while view: view = view[os.write(f, view):]
        os.fsync(f)
        return ident(os.fstat(f))
    finally: os.close(f)
def drop(fd, name, want):
    try:
        if ident(os.stat(name, dir_fd=fd, follow_symlinks=False)) == want: os.unlink(name, dir_fd=fd)
    except OSError: pass
def mkdir(fd, name):
    os.mkdir(name, 0o700, dir_fd=fd)
    sub = os.open(name, FOLDER, dir_fd=fd)
    try:
        st = os.fstat(sub)
        if not private(st) or os.listdir(sub): raise PermissionError('replaced folder')
        return ident(st)
    finally: os.close(sub)
if req['op'] == 'create-stage':
    try:
        if os.listdir(stage): raise PermissionError('not new')
        create(stage, 'owned.json', req['owned'])
        done({'ok': True, 'stage': ident(st), 'wheels': mkdir(stage, 'wheels')})
    except OSError: done({'ok': False, 'problem': 'stage'})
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
def step(s):
    head, _, name = s['path'].rpartition('/')
    fd = folder(head)
    if s['do'] == 'mkdir':
        expected[s['path']] = mkdir(fd, name)
        return expected[s['path']]
    if s['do'] == 'create': return create(fd, name, s.get('text', ''))
    if s['do'] == 'replace':
        try: st = os.stat(name, dir_fd=fd, follow_symlinks=False)
        except FileNotFoundError: st = None
        if st is not None and not matches(s['expect'], st, fd, name): raise PermissionError('unexpected target')
        temporary = '.' + name + '.' + os.urandom(8).hex() + '.tmp'
        made = create(fd, temporary, s['text'])
        try: os.rename(temporary, name, src_dir_fd=fd, dst_dir_fd=fd)
        except OSError: drop(fd, temporary, made); raise
        try: os.fsync(fd)
        except OSError: pass
        return made
    if s['do'] == 'link':
        st = os.stat(name, dir_fd=fd, follow_symlinks=False)
        if not stat.S_ISREG(st.st_mode) or ident(st) != s['ident'] or st.st_nlink != 1: raise PermissionError('changed file')
        os.link(name, s['to'], src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
        drop(fd, name, s['ident'])
        return s['ident']
    if s['do'] == 'rename':
        try: os.stat(name, dir_fd=fd, follow_symlinks=False)
        except FileNotFoundError: return None
        try: os.stat(s['to'], dir_fd=fd, follow_symlinks=False)
        except FileNotFoundError:
            os.rename(name, s['to'], src_dir_fd=fd, dst_dir_fd=fd)
            return True
        raise FileExistsError(s['to'])
    raise ValueError('unknown step')
if req['op'] == 'write':
    out = {}
    for s in req['steps']:
        try: out[s['path']] = step(s)
        except FileExistsError: done({'ok': False, 'problem': 'exists', 'path': s['path'], 'done': out})
        except (OSError, ValueError): done({'ok': False, 'problem': 'changed', 'path': s['path'], 'done': out})
    done({'ok': True, 'done': out})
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

// One support folder's staged environments, reached only through OWNED.
class OwnedStageFiles {
  constructor({ python, base, parts = ['runtime', 'environments'], spawnProcess = spawn, timeout, capture }) {
    Object.assign(this, { python, base, parts, spawnProcess, timeout, capture });
  }

  input(id, stage, request) { return JSON.stringify({ base: this.base, parts: this.parts, id, stage, ...request }); }

  // The helper's answer. Throws when it cannot run or answer (everything is then kept).
  async request(id, stage, request) {
    const result = await runOwned(this.spawnProcess, this.python, ['-I', '-S', '-B', '-c', OWNED], {
      cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'en_GB.UTF-8', ...NO_BYTECODE }, timeout: this.timeout, capture: this.capture, input: this.input(id, stage, request) });
    let answer = null;
    try { answer = JSON.parse(result.output.trim().split('\n').at(-1)); } catch {}
    if (result.code !== 0 || result.overflow || !answer || typeof answer !== 'object' || Array.isArray(answer)) throw new PreparationFailed('cleanup-failed', 'MultiWell could not check the preparation folder. Everything in it was kept.');
    return answer;
  }

  // The tool runs as the helper's own process (same group), in the checked stage folder.
  async exec(id, stage, executable, args, options) {
    const result = await runOwned(this.spawnProcess, this.python, ['-I', '-S', '-B', '-c', OWNED], { ...options, cwd: '/', input: this.input(id, stage, { op: 'exec', executable, args }) });
    if (result.code === REFUSED) throw changedStage();
    if (result.code === NO_TOOL) throw new PreparationFailed('tool-unavailable', 'A bundled runtime tool could not start.');
    return result;
  }
}

// What a `write` answer means: the identities written, or why nothing more was written.
function written(answer) {
  if (answer.ok) return answer.done;
  throw answer.problem === 'exists' ? foreignFiles() : changedStage();
}

// Removal operations for recorded install-output entries: each must still be the same
// entry, unchanged. A folder's own identity is enough; its size and time change as its
// recorded entries are removed.
function entryOperations(entries, roots = {}) {
  return {
    files: entries.filter(e => e[1] !== 'd').map(([rel, type, dev, ino, size, mtime]) => ({ path: rel, type, ident: [dev, ino], size, mtime })),
    folders: [...entries.filter(e => e[1] === 'd').map(([rel, , dev, ino]) => ({ path: rel, ident: [dev, ino] })), ...Object.entries(roots).filter(([, v]) => v).map(([rel, ident]) => ({ path: rel, ident }))],
  };
}

const snapshotDirs = snapshot => ({ ...snapshot.dirs, ...Object.fromEntries(snapshot.entries.filter(e => e[1] === 'd').map(e => [e[0], [e[2], e[3]]])) });

// Input on stdin: the support folder, the folder names below it, the first one's recorded
// [device, inode] (`expect`, null when none is recorded yet), whether missing folders may
// be made (`create`), the file name and text, and `same` (leave a file that already holds
// exactly this text). Each folder is opened with O_NOFOLLOW|O_DIRECTORY through its
// parent's descriptor and must be a private folder of this user; a link, another user's
// or a group-writable folder, or a first folder that is not the recorded one refuses
// before anything is written. The file is then replaced through the last descriptor:
// exclusive temporary, fsync, rename in that folder, folder fsync.
const RECORD = String.raw`
import json, os, stat, sys
req = json.loads(sys.stdin.read())
uid = os.getuid()
FOLDER = os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY
ident = lambda st: [str(st.st_dev), str(st.st_ino)]
private = lambda st: stat.S_ISDIR(st.st_mode) and st.st_uid == uid and not st.st_mode & 0o022
def done(value):
    print(json.dumps(value)); sys.stdout.flush(); sys.exit(0)
def enter(parent, name):
    try: return os.open(name, FOLDER, dir_fd=parent)
    except FileNotFoundError:
        if not req['create']: raise
    try: os.mkdir(name, 0o700, dir_fd=parent)
    except FileExistsError: pass
    return os.open(name, FOLDER, dir_fd=parent)
try:
    folder = os.open(req['base'], FOLDER)
    if not private(os.fstat(folder)): raise PermissionError('base')
    bound = None
    for part in req['parts']:
        child = enter(folder, part); os.close(folder); folder = child
        st = os.fstat(folder)
        if not private(st): raise PermissionError('folder')
        if bound is None:
            bound = ident(st)
            if req['expect'] is not None and bound != req['expect']: raise PermissionError('replaced')
except OSError:
    done({'ok': False, 'problem': 'folder'})
name, data = req['name'], req['text'].encode()
if req['same']:
    current = None
    try:
        f = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
        try:
            if stat.S_ISREG(os.fstat(f).st_mode):
                current = b''
                while len(current) <= len(data):
                    chunk = os.read(f, len(data) + 1 - len(current))
                    if not chunk: break
                    current += chunk
        finally: os.close(f)
    except OSError: pass
    if current == data: done({'ok': True, 'folder': bound, 'unchanged': True})
temporary = '.' + name + '.' + os.urandom(8).hex() + '.tmp'
made = None
try:
    f = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=folder)
    try:
        made = ident(os.fstat(f))
        view = memoryview(data)
        while view: view = view[os.write(f, view):]
        os.fsync(f)
    finally: os.close(f)
    os.rename(temporary, name, src_dir_fd=folder, dst_dir_fd=folder)
except OSError:
    try:
        if made is not None and ident(os.stat(temporary, dir_fd=folder, follow_symlinks=False)) == made: os.unlink(temporary, dir_fd=folder)
    except OSError: pass
    done({'ok': False, 'problem': 'write'})
try: os.fsync(folder)
except OSError: pass
done({'ok': True, 'folder': bound, 'file': made})
`;
const RECORD_TIMEOUT = 30_000, RECORD_OUTPUT = 64 * 1024;
const NAME = /^(?!\.\.?$)[^/\0]{1,255}$/;
const isIdent = value => Array.isArray(value) && value.length === 2 && value.every(v => typeof v === 'string' && /^[0-9]{1,24}$/.test(v));

// One file directly in <base>/<parts...>, written by the bundled interpreter through
// checked folder descriptors (RECORD). Resolves to { folder, file?, unchanged? }, where
// `folder` is the first part's [device, inode]; rejects when the helper cannot run or
// refuses. There is no path-based fallback: without the helper nothing is written.
// A write already inside the helper follows the folder it opened even if that folder is
// then moved; the next write refuses unless its first folder is still `expect`.
async function writeOwnedFile({ python, base, parts, name, text, expect = null, create = false, same = false, spawnProcess = spawn }) {
  if (!Array.isArray(parts) || !parts.length || ![...parts, name].every(part => typeof part === 'string' && NAME.test(part)) || typeof text !== 'string' || (expect !== null && !isIdent(expect))) throw new TypeError('Invalid owned file.');
  const result = await runOwned(spawnProcess, python, ['-I', '-S', '-B', '-c', RECORD], {
    cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'en_GB.UTF-8', ...NO_BYTECODE }, timeout: RECORD_TIMEOUT, capture: RECORD_OUTPUT,
    input: JSON.stringify({ base, parts, name, text, expect, create: Boolean(create), same: Boolean(same) }) });
  let answer = null;
  try { answer = JSON.parse(result.output.trim().split('\n').at(-1)); } catch {}
  if (result.code !== 0 || result.overflow || !answer?.ok || !isIdent(answer.folder)) throw new Error('The runtime folder changed or is not private. Nothing was written.');
  return answer;
}

module.exports = { OwnedStageFiles, runOwned, written, entryOperations, snapshotDirs, changedStage, writeOwnedFile, NO_BYTECODE, PreparationFailed, PreparationStopped };
