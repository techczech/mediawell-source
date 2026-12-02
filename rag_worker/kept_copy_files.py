"""Descriptor-relative file operations used by kept-copy publication and recovery."""
import hashlib
import json
import os
from secrets import token_hex
import stat

from .desktop_config import DesktopError
from .vault_record import _fsync, _open_dir

CHUNK = 1024 * 1024


class CopyError(DesktopError):
    """Fixed messages safe to show in the window."""


def signature(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def fd_identity(fd):
    info = os.fstat(fd)
    return info.st_dev, info.st_ino


def digest_at(parent, name, watch=lambda: None):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(name, flags, dir_fd=parent), 'rb') as stream:
        before = os.fstat(stream.fileno())
        if not stat.S_ISREG(before.st_mode):
            raise CopyError('A file changed while MultiWell was reading it.')
        digest = hashlib.sha256()
        while block := stream.read(CHUNK):
            watch()
            digest.update(block)
        if signature(os.fstat(stream.fileno())) != signature(before):
            raise CopyError('A file changed while MultiWell was reading it.')
        return digest.hexdigest()


def _open_json(envelope, name):
    return os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=envelope)


def _write_json(fd, entries):
    with os.fdopen(fd, 'w') as output:
        json.dump(entries, output, ensure_ascii=False)
        output.flush()
        _fsync(output.fileno())


def write_json(envelope, name, entries):
    _write_json(_open_json(envelope, name), entries)


def replace_json(envelope, name, entries):
    temporary = '.save-' + token_hex(16)
    fd = _open_json(envelope, temporary)
    try:
        _write_json(fd, entries)
        os.replace(temporary, name, src_dir_fd=envelope, dst_dir_fd=envelope)
        _fsync(envelope)
    finally:
        try:
            os.unlink(temporary, dir_fd=envelope)
        except FileNotFoundError:
            pass


def storage_walk(root, parts, create=False):
    device = os.fstat(root).st_dev
    fd = os.dup(root)
    try:
        for name in parts:
            child = _open_dir(name, fd, create)
            os.close(fd)
            fd = child
            if os.fstat(fd).st_dev != device:
                raise CopyError('A kept folder is on a different disk from MultiWell storage.')
        return fd
    except BaseException:
        os.close(fd)
        raise


def read_json(envelope, name, limit):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(name, flags, dir_fd=envelope)) as saved:
        info = os.fstat(saved.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            raise CopyError('The copy receipt could not be read.')
        return json.load(saved)


def stat_at(parent, name):
    try:
        return os.stat(name, dir_fd=parent, follow_symlinks=False)
    except FileNotFoundError:
        return None
