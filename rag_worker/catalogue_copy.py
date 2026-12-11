"""A verified copy of a catalogue that may still be open. Standard library only.

Run by the library migration with the bundled base interpreter, like desktop_relocation. The old
catalogue is opened read-only and copied with SQLite's backup API, so a write-ahead log not yet
merged into the database is included, and a writer that appears anyway cannot tear the copy.
`immutable=1` is never used: it does not read that log, so it silently loses committed rows.
A read-only connection leaves the database and any non-empty log byte for byte as they were; its
one trace is SQLite's own -shm index and an empty -wal, which the next normal open removes.

The comparison covers every table, including ones this code has never heard of, with only the
relocated columns normalised, so a future table cannot be dropped unnoticed.

Nothing here may reach the original. Paths are compared by device and inode before anything is
removed or written, because a link makes two spellings of one place.
"""
import hashlib
import json
import os
import secrets
import sqlite3
import stat
from urllib.parse import quote

from .catalogue_identity import scope_fingerprint
from .desktop_relocation import Refused
from .source_bindings import open_bound
from .source_handles import SourceRefused, revision_of


def _read_only(path):
    db = sqlite3.connect('file:' + quote(path) + '?mode=ro', uri=True, isolation_level=None)
    db.row_factory = sqlite3.Row
    return db


def _owned(path):
    """A catalogue only this migration uses: closing the last connection removes its log files."""
    db = sqlite3.connect(path, isolation_level=None)
    db.row_factory = sqlite3.Row
    return db


def _sync(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _unlink_quietly(name, folder):
    try:
        os.unlink(name, dir_fd=folder)
    except FileNotFoundError:
        pass


def _same(one, other):
    return (one.st_dev, one.st_ino) == (other.st_dev, other.st_ino)


def _separate_folder(source, target):
    """An open descriptor of `target`'s folder, once that folder is proven apart from `source`:
    a real folder, not `source`'s and not inside it, holding no name for `source` or its logs.
    Refused otherwise, before anything can be removed. The caller closes the descriptor."""
    origin_folder, name = os.path.dirname(source), os.path.basename(target)
    try:
        folder = os.open(os.path.dirname(target), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError:
        raise Refused('unsafe-target') from None
    try:
        apart = os.stat(origin_folder)
        originals = [os.stat(source + suffix) for suffix in ('', '-wal', '-shm') if os.path.lexists(source + suffix)]
        current = os.path.realpath(os.path.dirname(target))
        while True:
            if _same(os.stat(current), apart):
                raise Refused('unsafe-target')
            if current == os.path.dirname(current):
                break
            current = os.path.dirname(current)
        if _same(os.fstat(folder), apart):
            raise Refused('unsafe-target')
        for suffix in ('', '-wal', '-shm'):
            try:
                seen = os.stat(name + suffix, dir_fd=folder)
            except FileNotFoundError:
                continue
            if any(_same(seen, original) for original in originals):
                raise Refused('unsafe-target')
    except BaseException as error:
        os.close(folder)
        if isinstance(error, OSError):
            raise Refused('unsafe-target') from None
        raise
    return folder


def _wal_has_data(name, folder):
    try:
        return os.stat(name + '-wal', dir_fd=folder, follow_symlinks=False).st_size > 0
    except FileNotFoundError:
        return False


def _journal_is_hot(name, folder):
    """Whether a rollback journal beside the staged catalogue may still hold pages to restore.
    SQLite treats a journal whose first byte is zero as finished. Anything but a plain file it can
    read counts as hot, so the recovery below refuses it rather than skipping it."""
    try:
        entry = os.stat(name + '-journal', dir_fd=folder, follow_symlinks=False)
        if not stat.S_ISREG(entry.st_mode):
            return True
        if not entry.st_size:
            return False
        fd = os.open(name + '-journal', os.O_RDONLY | os.O_NOFOLLOW, dir_fd=folder)
        try:
            return os.read(fd, 1) != b'\0'
        finally:
            os.close(fd)
    except FileNotFoundError:
        return False
    except OSError:
        return True


def _recover_staged_log(target, name, folder):
    """Let SQLite finish what a crashed writer left beside the staged catalogue, in place: a WAL is
    checkpointed on close, a hot rollback journal is rolled back on the first read. Refused, with
    the staged catalogue and its logs kept, when that cannot be done or is not proved."""
    try:
        if not _same(os.stat(os.path.dirname(target), follow_symlinks=False), os.fstat(folder)):
            raise Refused('database-busy')
        for suffix in ('', '-wal', '-shm', '-journal'):
            try:
                entry = os.stat(name + suffix, dir_fd=folder, follow_symlinks=False)
            except FileNotFoundError:
                if not suffix:
                    raise
                continue
            if not stat.S_ISREG(entry.st_mode) or entry.st_nlink != 1:
                raise Refused('database-busy')

        db = sqlite3.connect('file:' + quote(target) + '?mode=rw', uri=True, timeout=0, isolation_level=None)
        try:
            # A failed check must leave the WAL in place. After a successful check
            # let SQLite checkpoint on last close, which requires an exclusive lock.
            # A hot rollback journal is rolled back by this first read, as on any open.
            db.setconfig(sqlite3.SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, True)
            if db.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
                raise Refused('database-busy')
            db.setconfig(sqlite3.SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, False)
        finally:
            db.close()
        if _wal_has_data(name, folder) or _journal_is_hot(name, folder):
            raise Refused('database-busy')
    except (OSError, sqlite3.Error):
        raise Refused('database-busy') from None


def backup(source, target):
    """Copy the source and fold the copy's log in before replacing the private staged catalogue.

    A log a crashed writer left beside the staged catalogue is settled first. A rollback journal
    left beside the new file would otherwise be played back over it on its next open."""
    folder = _separate_folder(source, target)
    try:
        name = os.path.basename(target)
        partial = target + '.partial'
        for suffix in ('.partial', '.partial-wal', '.partial-shm', '.partial-journal'):
            _unlink_quietly(name + suffix, folder)
        origin = _read_only(source)
        try:
            copy = sqlite3.connect(partial, isolation_level=None)
            try:
                origin.backup(copy)
                copy.execute('PRAGMA wal_checkpoint(TRUNCATE)')
                if [tuple(row) for row in copy.execute('PRAGMA integrity_check').fetchall()] != [('ok',)]:
                    raise ValueError('The copied catalogue failed its integrity check.')
            finally:
                copy.close()
        finally:
            origin.close()
        os.chmod(partial, 0o600)
        _sync(partial)
        if _wal_has_data(name, folder) or _journal_is_hot(name, folder):
            try:
                _recover_staged_log(target, name, folder)
            except Refused:
                # The migration lock serialises attempts in this staging folder.
                try:
                    _unlink_quietly(name + '.partial', folder)
                except OSError:
                    pass
                raise
        for suffix in ('-wal', '-shm', '-journal'):
            _unlink_quietly(name + suffix, folder)
        os.rename(name + '.partial', name, src_dir_fd=folder, dst_dir_fd=folder)
        os.fsync(folder)
        return {'bytes': os.stat(name, dir_fd=folder).st_size}
    finally:
        os.close(folder)


def clone_probe(source, target):
    """Whether this disk can clone `source` to `target`. The caller removes `target`."""
    import ctypes
    try:
        clonefile = ctypes.CDLL(None, use_errno=True).clonefile
    except (OSError, AttributeError):
        return {'cloned': False}
    return {'cloned': clonefile(os.fsencode(source), os.fsencode(target), 0) == 0}


def _tables(db):
    return sorted(row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"))


def _schema(db):
    return sorted(tuple(row) for row in db.execute("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'"))


def _encoded(value):
    if value is None:
        return b'n'
    if isinstance(value, bytes):
        return b'b' + hashlib.sha256(value).digest()
    return (b'i' if isinstance(value, int) else b'f' if isinstance(value, float) else b't') + repr(value).encode('utf-8', 'surrogatepass')


def _rows(db, table):
    quoted = '"' + table.replace('"', '""') + '"'
    try:
        return db.execute(f'SELECT rowid, * FROM {quoted} ORDER BY rowid')
    except sqlite3.OperationalError:  # WITHOUT ROWID: stored in key order
        return db.execute(f'SELECT * FROM {quoted}')


def _digest_table(db, table, normalise, olds=(), left=None):
    sha, count = hashlib.sha256(), 0
    cursor = _rows(db, table)
    names = [column[0] for column in cursor.description]
    for row in cursor:
        count += 1
        for name, value in zip(names, row):
            value = normalise(table, name, value)
            sha.update(_encoded(value) + b'\x00')
            if isinstance(value, str) and any(old in value for old in olds):
                key = f'{table}.{name}'
                left[key] = left.get(key, 0) + 1
    return sha.hexdigest(), count


def _mapped(value, olds, new):
    if isinstance(value, str):
        for old in olds:
            if value.startswith(old):
                return new + value[len(old):]
    return value


def _normal_snapshot(text, olds, new):
    """A research snapshot with its locations moved and what relocation may change set aside:
    stats of moved files and the fingerprint, which is checked separately by whether it is current."""
    from .desktop_relocation import _relocate_snapshot
    try:
        snapshot = json.loads(text)
    except ValueError:
        return text
    if not isinstance(snapshot, dict):
        return text
    for old in olds:
        _relocate_snapshot(snapshot, old, new)
    snapshot.pop('scope_fingerprint', None)
    return json.dumps(snapshot, sort_keys=True, ensure_ascii=False)


def _bound_file(binding):
    """The file a stored binding names. Raises on a binding that cannot say."""
    if not isinstance(binding.get('root'), str) or not isinstance(binding.get('names'), list) or not binding['names']:
        raise ValueError('binding')
    return os.path.normpath('/'.join([binding['root'].rstrip('/'), *binding['names']]))


def _normal_binding(text, olds, new):
    """A binding into the moved folder is judged by the file it names: its root, identity and
    revision are new by design. A binding to anywhere else must be unchanged, byte for byte."""
    try:
        location = _mapped(_bound_file(json.loads(text)), olds, new)
    except (ValueError, TypeError, AttributeError):
        return text
    return 'moved:' + location if location.startswith(new) else text


def _normaliser(olds, new):
    def normalise(table, name, value):
        if (table, name) in (('recordings', 'path'), ('passages', 'frame')):
            return _mapped(value, olds, new)
        if (table, name) == ('research_operations', 'snapshot'):
            return _normal_snapshot(value, olds, new)
        if (table, name) == ('canonical_source_bindings', 'binding'):
            return _normal_binding(value, olds, new)
        return value
    return normalise


def _named_counts(db, tables):
    count = lambda table, where='1': db.execute(f'SELECT COUNT(*) FROM {table} WHERE {where}').fetchone()[0] if table in tables else 0
    return {'items': count('recordings'), 'passages': count('passages'), 'research': count('research_operations'),
            'judgements': count('research_judgements'),
            'vectors': count('passages', 'text_vector IS NOT NULL') + count('passages', 'frame_vector IS NOT NULL')}


def _current_research(db, tables):
    if 'research_operations' not in tables:
        return 0
    current = 0
    for row in db.execute('SELECT snapshot FROM research_operations ORDER BY id').fetchall():
        try:
            snapshot = json.loads(row[0])
            current += isinstance(snapshot, dict) and 'scope_fingerprint' in snapshot and \
                scope_fingerprint(db, snapshot) == snapshot['scope_fingerprint']
        except (ValueError, KeyError, TypeError, sqlite3.Error):
            pass
    return current


def _references(db, tables, prefix, folder):
    """App-owned files the catalogue names under `prefix`: how many, how many are not on disk."""
    named, missing = 0, 0
    queries = []
    if 'recordings' in tables:
        queries.append('SELECT path FROM recordings')
    if 'passages' in tables:
        queries.append('SELECT DISTINCT frame FROM passages WHERE frame IS NOT NULL')
    for query in queries:
        for (value,) in db.execute(query):
            if isinstance(value, str) and value.startswith(prefix):
                named += 1
                missing += not os.path.lexists(os.path.join(folder, value[len(prefix):]))
    return named, missing


def _fresh_binding(folder, root, relative, digest):
    """A checked binding to `relative` in the copy at `folder`, which will be published at `root`.
    The folder keeps its device and inode when it is renamed there, so what is proven here holds
    there. None when the copy cannot be opened as the binding says, with the recorded hash."""
    names = relative.split('/')
    key = secrets.token_bytes(32)
    try:
        seen = os.lstat(folder)
        ancestors, current = [], folder
        for name in names[:-1]:
            current = os.path.join(current, name)
            step = os.lstat(current)
            ancestors.append([step.st_dev, step.st_ino])
        leaf = os.lstat(os.path.join(current, names[-1]))
        binding = dict(root=root, device=seen.st_dev, inode=seen.st_ino, key=key.hex(), names=names,
                       ancestors=ancestors, revision=revision_of(key, leaf))
        with open_bound((digest, dict(binding, root=folder))):
            pass
    except (OSError, SourceRefused, ValueError):
        return None
    return binding


def rebind(path, old_roots, new_root, staged_root):
    """In the vault's copy only: point source bindings inside the old folder at the copied files.

    A binding outside the old folder stays as it is. One that cannot be rebound, or cannot say
    where it points, is listed in `unbound` and left: the caller refuses to go on. One transaction,
    and a rebound row no longer names the old folder, so a repeat after a crash is safe."""
    olds = sorted({root.rstrip('/') + '/' for root in old_roots}, key=len, reverse=True)
    new = new_root.rstrip('/')
    db = _owned(path)
    try:
        if 'canonical_source_bindings' not in _tables(db):
            return {'rebound': 0, 'unbound': []}
        changes, unbound = [], []
        for row in db.execute('SELECT recording_id, sha256, binding FROM canonical_source_bindings ORDER BY recording_id').fetchall():
            try:
                location = _bound_file(json.loads(row['binding']))
            except (ValueError, TypeError, AttributeError):
                unbound.append(row['recording_id'])
                continue
            old = next((old for old in olds if location.startswith(old)), None)
            if old is None:
                continue
            fresh = _fresh_binding(staged_root.rstrip('/'), new, location[len(old):], row['sha256'])
            if fresh is None:
                unbound.append(row['recording_id'])
            else:
                changes.append((json.dumps(fresh, ensure_ascii=False, separators=(',', ':')), row['recording_id']))
        db.execute('BEGIN IMMEDIATE')
        db.executemany('UPDATE canonical_source_bindings SET binding=? WHERE recording_id=?', changes)
        db.execute('COMMIT')
        return {'rebound': len(changes), 'unbound': unbound}
    finally:
        db.close()


def _bindings_broken(db, tables, new, folder):
    """How many bindings to the moved folder do not open, with their hash, in the copy at `folder`."""
    if 'canonical_source_bindings' not in tables:
        return 0
    broken = 0
    for row in db.execute('SELECT sha256, binding FROM canonical_source_bindings').fetchall():
        try:
            binding = json.loads(row['binding'])
            if binding.get('root') != new.rstrip('/'):
                continue
            with open_bound((row['sha256'], dict(binding, root=folder.rstrip('/')))):
                pass
        except (OSError, SourceRefused, ValueError, KeyError, TypeError, AttributeError):
            broken += 1
    return broken


def counts(path):
    """Row counts of a catalogue after its integrity check, for the switch to the new side."""
    db = _owned(path)
    try:
        if [tuple(row) for row in db.execute('PRAGMA integrity_check').fetchall()] != [('ok',)]:
            return {'intact': False}
        return {'intact': True, 'counts': _named_counts(db, set(_tables(db)))}
    finally:
        db.close()


def compare(source, staged, source_roots, staged_root, new_root):
    """Is `staged` the old catalogue with only its app-owned locations moved?

    `source_roots` are the old folder's spellings (as given and resolved); `staged_root` is where
    the staged folder is now; `new_root` where it will be published, which is what the staged
    catalogue already names. Returns {same, differences, counts, tables, references}."""
    olds = sorted({root.rstrip('/') + '/' for root in source_roots}, key=len, reverse=True)
    new = new_root.rstrip('/') + '/'
    os.close(_separate_folder(source, staged))
    origin, copy = _read_only(source), _owned(staged)
    try:
        differences = []
        if [tuple(row) for row in copy.execute('PRAGMA integrity_check').fetchall()] != [('ok',)]:
            differences.append('integrity')
        if _schema(origin) != _schema(copy):
            differences.append('schema')
        tables = _tables(origin)
        table_counts, left = {}, {}
        for table in tables:
            before = _digest_table(origin, table, _normaliser(olds, new), olds, left)
            after = _digest_table(copy, table, _normaliser((), new))
            table_counts[table] = before[1]
            if before != after:
                differences.append(table)
        names = set(tables)
        counted = _named_counts(origin, names)
        if counted != _named_counts(copy, names):
            differences.append('counts')
        current = _current_research(origin, names)
        if current != _current_research(copy, names):
            differences.append('research-currency')
        named = before_missing = 0
        for old in olds:
            found, absent = _references(origin, names, old, source_roots[0])
            named += found
            before_missing += absent
        after_named, after_missing = _references(copy, names, new, staged_root)
        if (named, before_missing) != (after_named, after_missing):
            differences.append('references')
        if _bindings_broken(copy, names, new, staged_root):
            differences.append('bindings')
        return {'same': not differences, 'differences': differences, 'counts': counted | {'currentResearch': current},
                'tables': table_counts, 'references': {'named': named, 'missing': before_missing},
                # Text outside the moved columns that still names the old folder: stored paths the
                # relocation does not know about. They still resolve, since the old folder stays.
                'oldPathsLeft': left}
    finally:
        origin.close()
        copy.close()
