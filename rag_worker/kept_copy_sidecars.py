"""Keep a copied file's record with its bytes when Update replaces the file."""
from contextlib import contextmanager
import fcntl
import stat

from .kept_copy_files import CopyError, stat_at
from .vault_record import (
    RecordError, SCHEMA_VERSION, _atomic_write, _check_schema, _dump, _load_yaml,
    _read_at, _split, _validate_item, digest_of, kind_for,
)


@contextmanager
def record_lock(directory):
    # RecordStore.save uses this same directory lock.
    fcntl.flock(directory, fcntl.LOCK_EX)
    try:
        yield
    finally:
        fcntl.flock(directory, fcntl.LOCK_UN)


def sidecar(directory, name):
    path = name + '.md'
    info = stat_at(directory, path)
    if info and (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1):
        raise CopyError('A copied record could not be verified safely.')
    return _read_at(directory, path) if info else None


def sidecar_digest(directory, name):
    data = sidecar(directory, name)
    return digest_of(data) if data is not None else None


def rekey(raw, old_path, new_path):
    try:
        front, body = _split(raw)
        meta = _load_yaml(front)
        if _check_schema(meta):
            return raw  # preserve newer records byte-for-byte
        _validate_item(meta, old_path)
    except RecordError:
        return raw  # an unreadable record still belongs to the person
    meta['path'] = new_path
    return _dump(meta, body)


def fresh_record(path, fingerprint):
    return _dump({'schema_version': SCHEMA_VERSION, 'path': path,
                  'fingerprint': fingerprint, 'kind': kind_for(path)}, '')


def write_sidecar(directory, name, raw, base):
    current = sidecar_digest(directory, name)
    if current == digest_of(raw):
        return
    if current != base:
        raise CopyError('A copied record changed during the update. Open the copy and try again.')
    _atomic_write(directory, name + '.md', raw, base)
