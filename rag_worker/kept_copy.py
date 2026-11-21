"""Private, descriptor-bound storage for verified copies of vault folders."""
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import threading
import unicodedata

from .desktop_config import DesktopError
from .task_scope import readable
from .vault_record import _fsync, _is_reserved, _open_dir, _open_root, _walk, is_sidecar

ROOT = 'kept-copies'
ID = re.compile(r'[0-9a-f]{32}\Z')
MAX_FILES = 100_000
MAX_DEPTH = 32
CHUNK = 1024 * 1024


class CopyError(DesktopError):
    """Fixed messages safe to show in the window."""


def free_bytes(fd):
    space = os.fstatvfs(fd)
    return space.f_bavail * space.f_frsize


def signature(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


@contextmanager
def checked_root(place, private=False):
    try:
        fd = _open_root(Path(place['path']))
    except OSError:
        raise CopyError('A folder is no longer connected.') from None
    try:
        info = os.fstat(fd)
        if (str(info.st_dev), str(info.st_ino)) != (place['device'], place['inode']):
            raise CopyError('A folder moved or was replaced. Open the vault again.')
        if private:
            require_private(info)
        yield fd
    finally:
        os.close(fd)


def require_private(info):
    if info.st_uid != os.getuid() or info.st_mode & 0o022:
        raise CopyError('MultiWell storage could not be verified.')


@contextmanager
def storage(support, create=False):
    with checked_root(support, private=True) as root:
        fd = _open_dir(ROOT, root, create)
        try:
            found = os.fstat(fd)
            require_private(found)
            if found.st_dev != os.fstat(root).st_dev:
                raise CopyError('MultiWell storage is on a different disk from its data folder.')
            yield fd
        finally:
            os.close(fd)


def separate(source, support):
    one, two = Path(source['path']), Path(support['path'])
    if one == two or one in two.parents or two in one.parents:
        raise CopyError('Choose a source folder separate from MultiWell storage.')


def inventory(root):
    items = {}

    def walk(fd, path):
        if len(path) > MAX_DEPTH:
            raise CopyError('This folder has files nested too deeply to keep a copy.')
        with os.scandir(fd) as listed:
            for entry in sorted(listed, key=lambda child: child.name):
                name = entry.name
                where = path + (name,)
                if name.startswith('.') or _is_reserved(name):
                    continue
                if entry.is_dir(follow_symlinks=False):
                    sub = _open_dir(name, fd, False)
                    try:
                        walk(sub, where)
                    finally:
                        os.close(sub)
                elif entry.is_file(follow_symlinks=False) and readable('/'.join(where)):
                    if is_sidecar(name):
                        raise CopyError('A source file has a name reserved for records beside copied files.')
                    try:
                        '/'.join(where).encode('utf-8')
                        if len((name + '.md').encode('utf-8')) > 255:
                            raise ValueError
                    except (ValueError, UnicodeEncodeError):
                        raise CopyError('A file name is too long or cannot be used for its record.') from None
                    if len(items) >= MAX_FILES:
                        raise CopyError('This folder has too many files to keep a copy.')
                    items[where] = signature(entry.stat(follow_symlinks=False))
    walk(root, ())
    return items


def plan(source, support):
    separate(source, support)
    with checked_root(source) as start, checked_root(support, private=True) as target:
        items = inventory(start)
        return {'needed': sum(value[2] for value in items.values()), 'free': free_bytes(target), 'total': len(items)}


def digest_at(parent, name):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(name, flags, dir_fd=parent), 'rb') as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise CopyError('A file changed while MultiWell was reading it.')
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def copy_one(source, target, parts, expected, watch=lambda: None):
    parent = _walk(source, parts[:-1])
    try:
        dest = _walk(target, parts[:-1], create=True)
        try:
            name = parts[-1]
            flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
            with os.fdopen(os.open(name, flags, dir_fd=parent), 'rb') as original:
                info = os.fstat(original.fileno())
                if not stat.S_ISREG(info.st_mode) or signature(info) != expected:
                    raise CopyError('A file changed while MultiWell was copying it.')
                create = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
                sha, size = hashlib.sha256(), 0
                with os.fdopen(os.open(name, create, 0o600, dir_fd=dest), 'wb') as copied:
                    while block := original.read(CHUNK):
                        watch()
                        size += len(block)
                        sha.update(block)
                        copied.write(block)
                    copied.flush()
                    _fsync(copied.fileno())
                if size != expected[2] or signature(os.fstat(original.fileno())) != expected:
                    raise CopyError('A file changed while MultiWell was copying it.')
            digest = sha.hexdigest()
            if digest_at(dest, name) != digest:
                raise CopyError('MultiWell could not verify a copied file.')
            _fsync(dest)
            return {'bytes': size, 'sha256': digest}
        finally:
            os.close(dest)
    finally:
        os.close(parent)


def write_receipt(envelope, entries):
    fd = os.open('.receipt.json', os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=envelope)
    with os.fdopen(fd, 'w') as output:
        json.dump(entries, output, ensure_ascii=False)
        output.flush()
        _fsync(output.fileno())


def checked_id(value):
    if not isinstance(value, str) or not ID.fullmatch(value):
        raise CopyError('Choose a copy issued by MultiWell.')
    return value


def copy_folder(source, support, identifier, progress, watch=lambda: None):
    """Publish only a complete, fsynced, SHA-verified directory. The caller registers its identity."""
    identifier = checked_id(identifier)
    pending = '.pending-' + identifier
    separate(source, support)
    with checked_root(source) as start, checked_root(support, private=True) as target:
        items = inventory(start)
        if not items:
            raise CopyError('This folder has no supported files to copy.')
        needed = sum(value[2] for value in items.values())
        if needed > free_bytes(target):
            raise CopyError('There is not enough space to keep this copy.')
        # Two names that differ only by case or normalisation can collide on the copy's disk.
        def folded(parts):
            return tuple(unicodedata.normalize('NFC', name).casefold() for name in parts)

        seen = {}
        for parts in items:
            for i in range(1, len(parts) + 1):
                rel = parts[:i]
                unique = folded(rel)
                if seen.setdefault(unique, rel) != rel:
                    raise CopyError('Some names in this folder collide in MultiWell storage.')
        if any(folded((*parts[:-1], parts[-1] + '.md')) in seen for parts in items):
            raise CopyError('A source folder has a name reserved for records beside copied files.')
        with storage(support, create=True) as root:
            if not shutil.rmtree.avoids_symlink_attacks:
                raise CopyError('This computer cannot safely clean up an interrupted copy.')
            for name in os.listdir(root):
                if name.startswith('.pending-') and ID.fullmatch(name[9:]):
                    old = os.stat(name, dir_fd=root, follow_symlinks=False)
                    if stat.S_ISDIR(old.st_mode) and old.st_uid == os.getuid() and not old.st_mode & 0o077:
                        shutil.rmtree(name, dir_fd=root)
            os.mkdir(pending, 0o700, dir_fd=root)
            try:
                envelope = _open_dir(pending, root, False)
                try:
                    files = _open_dir('files', envelope, True)
                    try:
                        records, bytes_done = {}, 0
                        progress({'files': 0, 'total': len(items), 'bytes': 0, 'needed': needed})
                        for parts, expected in items.items():
                            watch()
                            result = copy_one(start, files, parts, expected, watch)
                            records['/'.join(parts)] = result
                            bytes_done += result['bytes']
                            progress({'files': len(records), 'total': len(items), 'bytes': bytes_done, 'needed': needed})
                        if items != inventory(start):
                            raise CopyError('Files changed during the copy. Try again.')
                        with checked_root(source):
                            pass
                        write_receipt(envelope, records)
                        _fsync(files)
                        info = os.fstat(files)
                    finally:
                        os.close(files)
                    _fsync(envelope)
                finally:
                    os.close(envelope)
                # Used only to prove that the publication is still under the checked storage root.
                with storage(support) as current:
                    if signature(os.fstat(current))[:2] != signature(os.fstat(root))[:2]:
                        raise CopyError('MultiWell storage changed during the copy.')
                try:
                    os.stat(identifier, dir_fd=root, follow_symlinks=False)
                except FileNotFoundError:
                    pass
                else:
                    raise CopyError('MultiWell already holds a copy with this identifier.')
                watch()
                os.rename(pending, identifier, src_dir_fd=root, dst_dir_fd=root)
            except BaseException:
                shutil.rmtree(pending, dir_fd=root, ignore_errors=True)
                raise
            _fsync(root)
    return {'path': str(Path(support['path']) / ROOT / identifier / 'files'),
            'device': str(info.st_dev), 'inode': str(info.st_ino)}


def library_records(support):
    """Create the record folder for a new My library, under the app-owned copy root."""
    with storage(support) as root:
        fd = _open_dir('library-records', root, True)
        try:
            info = os.fstat(fd)
            require_private(info)
        finally:
            os.close(fd)
    return {'path': str(Path(support['path']) / ROOT / 'library-records'),
            'device': str(info.st_dev), 'inode': str(info.st_ino)}


def discard(support, identifier, expected):
    """Discard the particular owned publication after registration was refused."""
    with storage(support) as root:
        folder = _open_dir(checked_id(identifier), root, False)
        try:
            require_private(os.fstat(folder))
            files = _open_dir('files', folder, False)
            try:
                found = os.fstat(files)
                if (str(found.st_dev), str(found.st_ino)) != (expected.get('device'), expected.get('inode')):
                    raise CopyError('The copy changed. MultiWell could not remove it safely.')
            finally:
                os.close(files)
        finally:
            os.close(folder)
        if not shutil.rmtree.avoids_symlink_attacks:
            raise CopyError('This computer cannot safely remove a copy.')
        shutil.rmtree(identifier, dir_fd=root)
        _fsync(root)


class CopyJobs:
    """At most one owned copy in the engine. Polling never admits a new path."""

    def __init__(self):
        self.lock = threading.Lock()
        self.id = None
        self.reply = {}

    def start(self, source, support, identifier):
        with self.lock:
            if self.reply.get('state') == 'copying':
                raise CopyError('A copy is already in progress.')
            self.id = checked_id(identifier)
            self.reply = {'state': 'copying'}
            cancelled = self.cancelled = threading.Event()

        def update(values):
            with self.lock:
                self.reply.update(values)

        def watch():
            if cancelled.is_set():
                raise CopyError('The copy was paused. Resume to start the copy again.')

        def work():
            try:
                result = copy_folder(source, support, identifier, update, watch)
                update({'state': 'complete', 'copy': result})
            except CopyError as error:
                update({'state': 'failed', 'detail': str(error)})
            except Exception:
                update({'state': 'failed', 'detail': 'MultiWell could not keep this copy. Check the folders and free space, then try again.'})

        threading.Thread(target=work, daemon=True, name='multiwell-kept-copy').start()

    def pause(self, identifier):
        with self.lock:
            if self.id != identifier or self.reply.get('state') != 'copying':
                raise CopyError('This copy is no longer in progress.')
            self.cancelled.set()

    def status(self, identifier):
        with self.lock:
            if self.id != identifier:
                raise CopyError('This copy is no longer in progress.')
            return dict(self.reply)


jobs = CopyJobs()
