"""Disposable Review facts in the private vault index, separate from the task ledger."""
from contextlib import ExitStack, closing, suppress
import ctypes
import json
import os
import sqlite3
import stat
import sys
from uuid import uuid4

from . import vault_record
from .embedding_space import PLACES_GENERATION
from .storage import CATALOGUE
from .vault_record import KIND_EXTENSIONS, ReviewFacts, _fsync


CACHE_FILE = 'review-facts.sqlite3'
CACHE_VERSION = 1
BATCH_ROWS = 5000
REVOKE_KEY = 'review-facts-revocation'
PENDING_REVOKE = 'review-facts.revoke-pending'
CACHE_ERRORS = (sqlite3.Error, OSError, OverflowError, UnicodeError)
SQLITE_COMPANIONS = ('-wal', '-shm', '-journal')
RECOVERY_DIR = f'{CACHE_FILE}.corrupt-current'
RECOVERY_FILES = (*(CACHE_FILE + suffix for suffix in SQLITE_COMPANIONS), CACHE_FILE)
RETAINED_RECEIPT = 'retained.json'
INCOMING_RECEIPT = 'incoming.json'
RECEIPT_LIMIT = 4096
FILE_IDENTITY_FIELDS = ('st_dev', 'st_ino', 'st_birthtime_ns', 'st_size', 'st_mtime_ns')


if sys.platform == 'darwin':
    class _MacStatFS(ctypes.Structure):
        # Darwin's 64-bit inode layout, from sys/mount.h.
        _fields_ = [
            ('sizes', ctypes.c_uint32 * 2),
            ('counts', ctypes.c_uint64 * 5),
            ('ids_and_flags', ctypes.c_uint32 * 6),
            ('filesystem', ctypes.c_char * 16),
            ('mount_names', ctypes.c_char * 2048),
            ('extension', ctypes.c_uint32 * 8),
        ]

    _libc = ctypes.CDLL(None)
    _fstatfs = getattr(_libc, 'fstatfs$INODE64', _libc.fstatfs)
    _fstatfs.argtypes = (ctypes.c_int, ctypes.POINTER(_MacStatFS))
    _fstatfs.restype = ctypes.c_int


def reliable_change_time(fd):
    """Allow known local filesystems on the open record root. An uncertain mount stays RAM-only."""
    if sys.platform == 'darwin':
        info = _MacStatFS()
        return _fstatfs(fd, ctypes.byref(info)) == 0 and info.filesystem in (b'apfs', b'hfs')
    return False


def _connect(path, mode, *, timeout=0):
    # Ordinary cache reads and writes do not wait. Revoke can briefly wait for
    # a separate catalogue writer after the task worker has stopped.
    return sqlite3.connect(f'{path.as_uri()}?mode={mode}', uri=True, timeout=timeout, isolation_level=None)


def _authority(root):
    path = root / CATALOGUE
    st = path.stat()
    with closing(_connect(path, 'ro')) as db:
        markers = dict(db.execute('SELECT key,value FROM metadata WHERE key IN (?,?)',
                                  (PLACES_GENERATION, REVOKE_KEY)))
    return json.dumps([st.st_dev, st.st_ino, markers.get(PLACES_GENERATION), markers.get(REVOKE_KEY),
                       vault_record.REVIEW_FACTS_VERSION])


def revoke_cache(root, *, timeout=0):
    """Invalidate earlier facts durably, even when the sidecar is busy or unreadable.

    Only an actual access reset writes this marker. Normal cache activity never
    changes the catalogue. Rebuild uses the generation in its existing transaction.
    """
    try:
        (root / CACHE_FILE).lstat()
    except FileNotFoundError:
        return
    with closing(_connect(root / CATALOGUE, 'rw', timeout=timeout)) as db:
        db.execute('INSERT OR REPLACE INTO metadata VALUES(?,?)', (REVOKE_KEY, uuid4().hex))


def revoke_pending(root):
    try:
        (root / PENDING_REVOKE).lstat()
    except FileNotFoundError:
        return False
    except OSError:
        # Without proof the pending marker is absent, do not reuse disk facts.
        pass
    return True


def remember_pending_revoke(root):
    """Record a refused catalogue write outside SQLite, for the next engine."""
    folder = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        try:
            marker = os.open(PENDING_REVOKE, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=folder)
        except FileExistsError:
            pass
        else:
            try:
                _fsync(marker)
            finally:
                os.close(marker)
        _fsync(folder)
    finally:
        os.close(folder)


def clear_pending_revoke(root):
    path = root / PENDING_REVOKE
    try:
        info = path.lstat()
    except FileNotFoundError:
        return
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1 or info.st_size:
        raise OSError('Unsafe Review cache revocation marker.')
    # A crash undoing this removal causes another retry, never stale reuse.
    path.unlink()


def _cache_file(root):
    path = root / CACHE_FILE
    for file in (path, *(path.with_name(path.name + suffix) for suffix in SQLITE_COMPANIONS)):
        try:
            st = file.lstat()
        except FileNotFoundError:
            continue
        _check_cache_file(st)
    return path


def _check_cache_file(st):
    if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or st.st_nlink != 1:
        raise OSError('Unsafe Review facts cache file.')


def _corruption(error):
    # Extended SQLite error codes retain the primary result in the low byte.
    code = getattr(error, 'sqlite_errorcode', 0) & 0xff
    return code in (sqlite3.SQLITE_CORRUPT, sqlite3.SQLITE_NOTADB)


def _file_identity(folder, name):
    try:
        st = os.stat(name, dir_fd=folder, follow_symlinks=False)
    except FileNotFoundError:
        return None
    _check_cache_file(st)
    # These values survive a rename and distinguish a substituted file.
    return [getattr(st, field, 0) for field in FILE_IDENTITY_FIELDS]


def _read_receipt(folder, name, slot):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    receipt = os.open(name, flags, dir_fd=folder)
    try:
        _check_cache_file(os.fstat(receipt))
        raw = os.read(receipt, RECEIPT_LIMIT + 1)
    finally:
        os.close(receipt)
    try:
        owner, files = json.loads(raw) if len(raw) <= RECEIPT_LIMIT else (None, None)
        if owner == slot and isinstance(files, dict) and all(
            key in RECOVERY_FILES and isinstance(value, list) and len(value) == len(FILE_IDENTITY_FIELDS)
            and all(type(part) is int for part in value) for key, value in files.items()
        ):
            return files
    except (ValueError, RecursionError):
        pass
    raise OSError('Unrecognised Review facts recovery receipt.')


def _write_receipt(folder, name, slot, files):
    temporary = f'.{name}.{uuid4().hex}.tmp'
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
    fd = os.open(temporary, flags, 0o600, dir_fd=folder)
    try:
        with os.fdopen(fd, 'w') as receipt:
            json.dump([slot, files], receipt)
            receipt.flush()
            _fsync(receipt.fileno())
        os.replace(temporary, name, src_dir_fd=folder, dst_dir_fd=folder)
    except OSError:
        with suppress(OSError):
            os.unlink(temporary, dir_fd=folder)
        raise
    _fsync(folder)


def _recovery_moves(live, archive, retained, incoming):
    """Check every reserved name before touching any member of either set."""
    if CACHE_FILE not in incoming:
        raise OSError('Missing main file in Review facts recovery.')
    moves = []
    for name in RECOVERY_FILES:
        source = _file_identity(live, name)
        target = _file_identity(archive, name)
        expected = incoming.get(name)
        if source is None and target == expected:
            continue  # Already moved, already retired, or absent in both sets.
        if source != expected or target not in (None, retained.get(name)):
            raise OSError('Unexpected file in Review facts recovery.')
        moves.append((name, source is not None))
    return moves


def _quarantine_once(live):
    """Use the original UUID backup when the retained slot cannot be trusted."""
    files = [name for name in RECOVERY_FILES if _file_identity(live, name) is not None]
    backup = f'{CACHE_FILE}.corrupt-{uuid4().hex}'
    for name in files:
        os.rename(name, backup + name[len(CACHE_FILE):], src_dir_fd=live, dst_dir_fd=live)


def _quarantine(root, *, corrupt=True):
    # The scan gate is held and the SQLite connection is closed. The receipt
    # binds each of the four reserved filenames to its original file identity.
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    with ExitStack() as stack:
        live = os.open(root, flags)
        stack.callback(os.close, live)
        incoming = None
        try:
            if corrupt:
                with suppress(FileExistsError):
                    os.mkdir(RECOVERY_DIR, 0o700, dir_fd=live)
            try:
                archive = os.open(RECOVERY_DIR, flags, dir_fd=live)
            except FileNotFoundError:
                if corrupt:
                    raise
                return
            stack.callback(os.close, archive)
            st = os.fstat(archive)
            if st.st_uid != os.getuid() or st.st_mode & 0o077:
                raise OSError('Unsafe Review facts recovery directory.')
            slot = ['MultiWell Review recovery v1', st.st_dev, st.st_ino]

            with suppress(FileNotFoundError):
                incoming = _read_receipt(archive, INCOMING_RECEIPT, slot)
            if incoming is None and not corrupt:
                return
            try:
                retained = _read_receipt(archive, RETAINED_RECEIPT, slot)
            except FileNotFoundError:
                # A kill before publication can leave the folder and a draft
                # receipt. Only initialise it if no cache file has been archived.
                if incoming is not None or any(_file_identity(archive, name) is not None for name in RECOVERY_FILES):
                    raise
                retained = {}
                _write_receipt(archive, RETAINED_RECEIPT, slot, retained)
                _fsync(live)
            publishing = incoming is None
            if publishing:
                incoming = {name: identity for name in RECOVERY_FILES
                            if (identity := _file_identity(live, name)) is not None}
            moves = _recovery_moves(live, archive, retained, incoming)
            if publishing:
                _write_receipt(archive, INCOMING_RECEIPT, slot, incoming)
        except OSError:
            if corrupt:
                _quarantine_once(live)
            else:
                # A stale receipt must allow an unrelated live database to open.
                # Keep SQLite away from an interrupted set or orphaned companions.
                main = _file_identity(live, CACHE_FILE)
                if main is None or (incoming is not None and main == incoming.get(CACHE_FILE)):
                    _quarantine_once(live)
            return

        # The existing receipt makes a partial move recognisable on the next
        # count. The main file moves last so SQLite never opens over an old WAL.
        for name, move_source in moves:
            if move_source:
                os.replace(name, name, src_dir_fd=live, dst_dir_fd=archive)
            else:
                os.unlink(name, dir_fd=archive)
        _fsync(live)
        _fsync(archive)
        os.replace(INCOMING_RECEIPT, RETAINED_RECEIPT, src_dir_fd=archive, dst_dir_fd=archive)
        _fsync(archive)


def _facts(raw):
    def pairs(items):
        if not isinstance(items, list) or any(
            not isinstance(pair, list) or len(pair) != 2 or not isinstance(pair[0], str)
            or type(pair[1]) is not int or pair[1] < 1 for pair in items
        ):
            raise ValueError('Invalid counters.')
        return tuple(tuple(pair) for pair in items)

    kind, waiting, pending, accepted, fields = json.loads(raw)
    if (kind not in KIND_EXTENSIONS or type(waiting) is not int or waiting < 0
            or not isinstance(fields, list) or any(not isinstance(field, str) for field in fields)):
        raise ValueError('Invalid Review facts.')
    return ReviewFacts(kind, waiting, pairs(pending), pairs(accepted), tuple(fields))


class DiskReviewFacts:
    """A scan uses only this binding of catalogue authority and cache format."""

    def __init__(self, root, db, authority, generation):
        self.root, self.db, self.authority, self.generation = root, db, authority, generation
        self.version = CACHE_VERSION
        self._corrupt = False

    @classmethod
    def open(cls, root):
        try:
            authority = _authority(root)
            _quarantine(root, corrupt=False)
            try:
                return cls._open_bound(root, authority)
            except sqlite3.DatabaseError as error:
                if not _corruption(error):
                    raise
                _quarantine(root)
                return cls._open_bound(root, authority)
        except CACHE_ERRORS:
            return None

    @classmethod
    def _open_bound(cls, root, authority):
        db = _connect(_cache_file(root), 'rwc')
        try:
            try:
                row = db.execute('SELECT version,authority,generation FROM basis WHERE id=1').fetchone()
            except sqlite3.OperationalError:
                row = None
            if row is None or row[:2] != (CACHE_VERSION, authority):
                cls._bind(db, authority)
                row = db.execute('SELECT version,authority,generation FROM basis WHERE id=1').fetchone()
            if row is not None and row[:2] == (CACHE_VERSION, authority) and isinstance(row[2], str):
                return cls(root, db, authority, row[2])
        except BaseException:
            db.close()
            raise
        db.close()
        return None

    @staticmethod
    def _bind(db, authority):
        if db.execute('PRAGMA journal_mode=WAL').fetchone()[0] != 'wal':
            raise sqlite3.OperationalError('Review facts cache needs WAL.')
        db.execute('BEGIN IMMEDIATE')
        with db:
            db.execute("""CREATE TABLE IF NOT EXISTS basis (
                id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL,
                authority TEXT NOT NULL, generation TEXT NOT NULL)""")
            db.execute("""CREATE TABLE IF NOT EXISTS facts (
                scope TEXT NOT NULL, path TEXT NOT NULL, root_id TEXT NOT NULL,
                generation TEXT NOT NULL, size INTEGER NOT NULL, ctime INTEGER NOT NULL,
                inode TEXT NOT NULL, device TEXT NOT NULL, value TEXT NOT NULL,
                PRIMARY KEY(scope,path)) WITHOUT ROWID""")
            row = db.execute('SELECT version,authority FROM basis WHERE id=1').fetchone()
            if row != (CACHE_VERSION, authority):
                # Change eligibility in one small commit. Old slots are reused
                # as the current generation is visited, without a bulk DELETE.
                db.execute('INSERT OR REPLACE INTO basis VALUES(1,?,?,?)',
                           (CACHE_VERSION, authority, uuid4().hex))

    def lookup(self, scope, path, root_id, stamp):
        if self._corrupt:
            return None
        size, ctime, inode, device = stamp
        try:
            row = self.db.execute(
                """SELECT value FROM facts WHERE scope=? AND path=? AND root_id=? AND generation=?
                   AND size=? AND ctime=? AND inode=? AND device=?""",
                (scope, path, root_id, self.generation, size, ctime, str(inode), str(device))).fetchone()
            return _facts(row[0]) if row is not None else None
        except (*CACHE_ERRORS, TypeError, ValueError, RecursionError) as error:
            self._corrupt = _corruption(error)
            return None

    def _commit(self, publication, operation, *, current=lambda: True):
        if self._corrupt:
            return False
        with publication() as watch:
            try:
                if self.version != CACHE_VERSION or _authority(self.root) != self.authority:
                    return False
            except CACHE_ERRORS:
                return False
            try:
                self.db.execute('BEGIN IMMEDIATE')
                with self.db:
                    bound = self.db.execute('SELECT version,authority,generation FROM basis WHERE id=1').fetchone()
                    if bound != (self.version, self.authority, self.generation) or not current():
                        return False
                    operation()
                    watch()
                    if not current():
                        self.db.rollback()
                        return False
                return True
            except CACHE_ERRORS as error:
                self._corrupt = _corruption(error)
                return False

    def upsert(self, rows, publication):
        def values():
            for scope, path, root_id, (size, ctime, inode, device), facts in rows:
                yield (scope, path, root_id, self.generation, size, ctime, str(inode), str(device), json.dumps(facts))
        return self._commit(publication, lambda: self.db.executemany('INSERT OR REPLACE INTO facts VALUES(?,?,?,?,?,?,?,?,?)', values()))

    def prune(self, seen, excluded, publication, current):
        if self._corrupt:
            return
        for scope, (root_id, paths) in seen.items():
            after = ''
            while True:
                try:
                    rows = self.db.execute(
                        'SELECT path,root_id FROM facts WHERE scope=? AND path>? ORDER BY path LIMIT ?',
                        (scope, after, BATCH_ROWS)).fetchall()
                except CACHE_ERRORS as error:
                    self._corrupt = _corruption(error)
                    return
                if not rows:
                    break
                gone = [(scope, path, binding) for path, binding in rows
                        if binding != root_id or
                        (path not in paths and (scope or path.split('/', 1)[0] not in excluded))]
                if gone and not self._commit(
                    publication, lambda: self.db.executemany(
                        'DELETE FROM facts WHERE scope=? AND path=? AND root_id=?', gone), current=current,
                ):
                    return
                after = rows[-1][0]

    def close(self):
        self.db.close()
        if self._corrupt:
            try:
                _quarantine(self.root)
            except OSError:
                pass
