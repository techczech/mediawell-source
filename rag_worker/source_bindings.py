"""Persisted checked original bindings. A bound source never falls back to its display path."""
from contextlib import contextmanager
import json

from .source_handles import RootBinding, SourceRefused


def binding_for(recording_id=None, *, path=None, expected_sha=None, database=None):
    if database is None:
        from .storage import CATALOGUE, database, DESKTOP, index_root
        if not DESKTOP or not (index_root() / CATALOGUE).is_file():
            return None
    with database() as db:
        if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='canonical_source_bindings'").fetchone():
            return None
        if recording_id is not None:
            row = db.execute('SELECT sha256,binding FROM canonical_source_bindings WHERE recording_id=?', (recording_id,)).fetchone()
        else:
            rows = db.execute('''SELECT b.sha256,b.binding FROM canonical_source_bindings b
                JOIN recordings r ON r.id=b.recording_id WHERE r.path=?''', (str(path),)).fetchall()
            if not rows:
                return None
            # A display path has no canonical authority. Legacy callers must supply
            # the full expected content identity; never choose an arbitrary row.
            rows = [row for row in rows if expected_sha and row['sha256'] == expected_sha]
            if len(rows) != 1:
                raise SourceRefused('ambiguous')
            row = rows[0]
        return (row['sha256'], json.loads(row['binding'])) if row else None


@contextmanager
def open_bound(binding, *, cancelled=None):
    digest, value = binding
    root = RootBinding(value['root'], bytes.fromhex(value['key']), value['device'], value['inode'])
    try:
        with root.open_item(tuple(value['names']), value['revision'], tuple(tuple(x) for x in value['ancestors'])) as handle:
            if handle.sha256(cancelled=cancelled) != digest:
                raise SourceRefused('changed')
            yield handle
            handle.ensure_unchanged()
    finally:
        root.close()


def bound_location(binding):
    """Where a binding points, as a path: for telling which folder a source is in, never for opening it."""
    value = binding[1]
    return '/'.join([value['root'].rstrip('/'), *value['names']])


def still_bound(binding):
    """Whether a bound source is still the revision it was bound at, without reading all of it."""
    _digest, value = binding
    root = None
    try:
        root = RootBinding(value['root'], bytes.fromhex(value['key']), value['device'], value['inode'])
        with root.open_item(tuple(value['names']), value['revision'], tuple(tuple(x) for x in value['ancestors'])):
            return True
    except (SourceRefused, OSError):
        return False
    finally:
        if root is not None:
            root.close()


def refuse_path_processing(recording):
    """An unqualified path-only decoder must fail closed for checked registrations."""
    binding = binding_for(recording['id']) if 'id' in recording.keys() else binding_for(path=recording['path'])
    if binding is not None:
        from .desktop_config import DesktopError
        raise DesktopError('This source requires checked descriptor processing, which is not available for this task yet.')
