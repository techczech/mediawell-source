"""App-owned preview cache: a descriptor-bound private folder that removes only what it published.

Binding walks the data folder's absolute path from `/` one name at a time without following
links (no-follow stat before and fstat after each open), requires the data folder to be this
user's and not writable by others, creates or opens `browse-cache` (owner-only) through the
data folder's descriptor, and records the device/inode of every directory in that chain.
Every later operation first re-walks the chain and refuses (no caching) if any identity
changed; it then works only through the held cache descriptor. No operation resolves a fresh
pathname to write, read or delete, and a failed binding is never retried by path.

Ownership is a receipt, never a filename: before a preview name becomes visible, the receipt
(device, inode, size, modification time) of the inode written is appended to an owner-only
journal and synced. Reads, eviction and engine-start cleanup act only on an entry whose
current identity equals its receipt. Unknown entries, and entries replaced since publication,
are left in place. Publication links the written inode to its final name exclusively, so an
existing file is never replaced. Removal renames the entry to a fresh random name, checks that
name's identity against the receipt, and only then unlinks it; a mismatch is linked back
without replacing anything (or left under that random name if its old name was taken again).

Limit: macOS has no unlink-by-descriptor call. Between the final identity check of the random
quarantine name and its unlink, a same-user process that has already discovered that freshly
generated name could substitute it. Ordinary substitution at a cache entry's own name, during
collection, deletion or publication, is preserved.
"""
from collections import OrderedDict
import errno
import fcntl
import os
import re
import secrets
import stat
import threading

from .source_handles import absolute_parts

CACHE_BUDGET_BYTES = 512 * 1024 * 1024
MAX_ENTRIES = 8192
ENTRY = re.compile(r'^p-[0-9a-f]{64}\.jpg$')
TEMPORARY = re.compile(r'^\.p-[0-9a-f]{32}\.tmp$')
QUARANTINE = re.compile(r'^\.q-[0-9a-f]{32}$')
JOURNALS = ('receipts-a.log', 'receipts-b.log')
MAGIC = b'mediawell-preview-receipts 1\n'
JOURNAL_MAX = 2 * 1024 * 1024
COMPACT_BYTES = 1024 * 1024
SCAN_MAX = 65536
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
READ_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
CREATE_FLAGS = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC
JOURNAL_FLAGS = os.O_RDWR | os.O_APPEND | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
PENDING = re.compile(rb'^T (\.p-[0-9a-f]{32}\.tmp) ([0-9]{1,20}) ([0-9]{1,20})$')
PUBLISHED = re.compile(rb'^P (p-[0-9a-f]{64}\.jpg) (\.p-[0-9a-f]{32}\.tmp) ([0-9]{1,20}) ([0-9]{1,20}) ([0-9]{1,20}) ([0-9]{1,20})$')
# A live receipt carried over by compaction (its temporary name no longer exists).
LIVE = re.compile(rb'^L (p-[0-9a-f]{64}\.jpg) ([0-9]{1,20}) ([0-9]{1,20}) ([0-9]{1,20}) ([0-9]{1,20})$')
ENTRY_MAX_BYTES = 512 * 1024


class Unavailable(Exception):
    """The bound folder chain changed or the cache cannot keep receipts: do not cache."""


# Descriptor seams. Tests instrument them to prove where entries are created, renamed and read.
def _open_at(name, flags, dir_fd, mode=0o600):
    return os.open(name, flags, mode, dir_fd=dir_fd)


def _rename_at(source, target, dir_fd):
    os.rename(source, target, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)


def _identity(st):
    return (st.st_dev, st.st_ino)


def _walk(parts):
    """Descriptor of /parts reached without following links, and the identity of each directory."""
    current = os.open('/', DIR_FLAGS)
    chain = [_identity(os.fstat(current))]
    try:
        for name in parts:
            before = os.stat(name, dir_fd=current, follow_symlinks=False)
            if not stat.S_ISDIR(before.st_mode):
                raise Unavailable()
            opened = os.open(name, DIR_FLAGS, dir_fd=current)
            os.close(current)
            current = opened
            if _identity(os.fstat(current)) != _identity(before):
                raise Unavailable()
            chain.append(_identity(before))
    except BaseException:
        os.close(current)
        raise
    return current, tuple(chain)


class _Receipt:
    __slots__ = ('device', 'inode', 'size', 'mtime')

    def __init__(self, device, inode, size=None, mtime=None):
        self.device, self.inode, self.size, self.mtime = device, inode, size, mtime

    def matches(self, st):
        """The entry is still the exact inode this cache wrote (pending temporaries: device/inode)."""
        return (stat.S_ISREG(st.st_mode) and st.st_uid == os.geteuid() and _identity(st) == (self.device, self.inode)
                and (self.size is None or (st.st_size, st.st_mtime_ns) == (self.size, self.mtime)))


class PreviewCache:
    """Disposable previews within a byte and entry budget. Only receipted, unchanged entries are removed."""

    NAME = ENTRY
    TEMPORARY = TEMPORARY

    def __init__(self, directory, budget=CACHE_BUDGET_BYTES, entry_max=ENTRY_MAX_BYTES):
        directory = os.fspath(directory)
        self.entry_max = entry_max
        self._parent = absolute_parts(os.path.dirname(directory))
        self._name = os.path.basename(directory)
        self.budget = budget
        self._lock = threading.Lock()
        self._state = 'unbound'
        self._fd = -1
        self._chain = None
        self._journals = []
        self._active = 0
        # Live receipts in publication order (oldest first): name -> _Receipt.
        self._live = OrderedDict()
        self._used = 0

    # Binding -----------------------------------------------------------------------------
    def _bind(self):
        """Once per engine: verify and hold the folder chain, open the journals, load receipts."""
        if self._state != 'unbound':
            return
        self._state = 'unavailable'
        if self._parent is None or not re.fullmatch(r'[A-Za-z0-9._-]{1,64}', self._name) or self._name in ('.', '..'):
            return
        try:
            data, chain = _walk(self._parent)
        except (OSError, Unavailable):
            return
        try:
            info = os.fstat(data)
            if info.st_uid != os.geteuid() or info.st_mode & 0o022:
                return
            try:
                os.mkdir(self._name, 0o700, dir_fd=data)
            except FileExistsError:
                pass
            before = os.stat(self._name, dir_fd=data, follow_symlinks=False)
            if not stat.S_ISDIR(before.st_mode):
                return
            fd = os.open(self._name, DIR_FLAGS, dir_fd=data)
        except OSError:
            return
        finally:
            os.close(data)
        info = os.fstat(fd)
        if _identity(info) != _identity(before) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            os.close(fd)
            return
        self._fd, self._chain = fd, chain + (_identity(info),)
        try:
            self._open_journals()
            self._load()
        except (OSError, Unavailable):
            self._disable()
            return
        self._state = 'bound'

    def _verify(self):
        """The chain from / must still name the bound folders; the held folder stays private."""
        if self._state == 'unbound':
            self._bind()
        if self._state != 'bound':
            raise Unavailable()
        try:
            fd, chain = _walk(tuple(self._parent) + (self._name,))
            os.close(fd)
            info = os.fstat(self._fd)
        except (OSError, Unavailable):
            raise Unavailable() from None
        if chain != self._chain or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise Unavailable()

    def _disable(self):
        for fd in self._journals:
            os.close(fd)
        self._journals = []
        if self._fd >= 0:
            os.close(self._fd)
        self._fd, self._state = -1, 'unavailable'
        self._live.clear()
        self._used = 0

    def close(self):
        with self._lock:
            self._disable()
            self._state = 'closed'

    # Receipt journals --------------------------------------------------------------------
    def _open_journals(self):
        for name in JOURNALS:
            try:
                fd = _open_at(name, JOURNAL_FLAGS, self._fd)
                created = False
            except FileNotFoundError:
                fd = _open_at(name, JOURNAL_FLAGS | os.O_CREAT | os.O_EXCL, self._fd)
                created = True
            self._journals.append(fd)
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1 or info.st_size > JOURNAL_MAX:
                raise Unavailable()
            if created:
                os.write(fd, MAGIC)
                os.fsync(fd)
            elif os.pread(fd, len(MAGIC), 0) != MAGIC:
                # Not a journal this cache wrote: never truncated, never trusted.
                raise Unavailable()
        try:
            # One engine per cache folder: a second engine on the same data does not cache.
            fcntl.flock(self._journals[0], fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise Unavailable() from None

    def _receipts(self):
        """Every receipt in both journals as (names it covers, receipt, published name or None).

        Malformed or partial lines are ignored: a lost receipt only leaves a file in place.
        """
        rows = []
        for fd in self._journals:
            size = os.fstat(fd).st_size
            if size > JOURNAL_MAX:
                raise Unavailable()
            for line in os.pread(fd, size, 0)[len(MAGIC):].split(b'\n'):
                match = PUBLISHED.match(line)
                if match:
                    name, temporary = match.group(1).decode(), match.group(2).decode()
                    receipt = _Receipt(*(int(value) for value in match.group(3, 4, 5, 6)))
                    rows.append(({name, temporary}, receipt, name))
                    continue
                match = LIVE.match(line)
                if match:
                    name = match.group(1).decode()
                    rows.append(({name}, _Receipt(*(int(value) for value in match.group(2, 3, 4, 5))), name))
                    continue
                match = PENDING.match(line)
                if match:
                    rows.append(({match.group(1).decode()}, _Receipt(int(match.group(2)), int(match.group(3))), None))
        return rows

    def _load(self):
        """Receipted previews of earlier engines count against the budget and can be evicted."""
        for _, receipt, name in self._receipts():
            if name is None or receipt.size > self.entry_max:
                continue
            self._forget(name)
            self._live[name] = receipt
            self._used += receipt.size

    def _append(self, line):
        fd = self._journals[self._active]
        if os.fstat(fd).st_size + len(line) > JOURNAL_MAX:
            raise Unavailable()
        written = os.write(fd, line)
        if written != len(line):
            raise Unavailable()
        os.fsync(fd)

    def _compact(self):
        """Live receipts to the other journal, then empty the current one: a crash leaves one complete."""
        target, current = self._journals[1 - self._active], self._journals[self._active]
        lines = b''.join(b'L %s %d %d %d %d\n' % (name.encode(), receipt.device, receipt.inode, receipt.size, receipt.mtime)
                         for name, receipt in self._live.items())
        os.ftruncate(target, 0)
        os.write(target, MAGIC + lines)
        os.fsync(target)
        os.ftruncate(current, 0)
        os.write(current, MAGIC)
        os.fsync(current)
        self._active = 1 - self._active

    # Identity-checked removal ------------------------------------------------------------
    def _remove(self, name, receipt):
        """True only if the receipted inode was unlinked; anything else at `name` stays."""
        try:
            if not receipt.matches(os.stat(name, dir_fd=self._fd, follow_symlinks=False)):
                return False
        except OSError:
            return False
        quarantine = f'.q-{secrets.token_hex(16)}'
        try:
            _rename_at(name, quarantine, self._fd)
        except OSError:
            return False
        try:
            moved = os.stat(quarantine, dir_fd=self._fd, follow_symlinks=False)
        except OSError:
            return False
        if receipt.matches(moved):
            try:
                os.unlink(quarantine, dir_fd=self._fd)
                return True
            except OSError:
                return False
        # Substituted between the check and the rename: restore it without replacing anything.
        try:
            os.link(quarantine, name, src_dir_fd=self._fd, dst_dir_fd=self._fd, follow_symlinks=False)
        except FileExistsError:
            return False
        except OSError:
            if stat.S_ISDIR(moved.st_mode):
                try:
                    os.stat(name, dir_fd=self._fd, follow_symlinks=False)
                except FileNotFoundError:
                    try:
                        _rename_at(quarantine, name, self._fd)
                    except OSError:
                        pass
            return False
        try:
            os.unlink(quarantine, dir_fd=self._fd)
        except OSError:
            pass
        return False

    def _forget(self, name):
        receipt = self._live.pop(name, None)
        if receipt is not None:
            self._used -= receipt.size

    # Operations --------------------------------------------------------------------------
    def get(self, key):
        """Cached bytes only if the entry is still the receipted, unchanged inode."""
        name = f'p-{key}.jpg'
        with self._lock:
            try:
                self._verify()
            except Unavailable:
                return None
            receipt = self._live.get(name)
            if receipt is None or receipt.size > self.entry_max:
                return None
            try:
                fd = _open_at(name, READ_FLAGS, self._fd)
            except OSError:
                self._forget(name)
                return None
            try:
                info = os.fstat(fd)
                if not receipt.matches(info):
                    self._forget(name)
                    return None
                content = os.pread(fd, receipt.size + 1, 0)
                if len(content) != receipt.size or not receipt.matches(os.fstat(fd)):
                    self._forget(name)
                    return None
                return content
            finally:
                os.close(fd)

    def put(self, key, data):
        """Exclusive, receipted publication within the budget; otherwise the preview is not kept."""
        name = f'p-{key}.jpg'
        if not ENTRY.match(name) or len(data) > min(self.budget, self.entry_max):
            return False
        with self._lock:
            try:
                self._verify()
            except Unavailable:
                return False
            if name in self._live:
                return True
            while self._live and (self._used + len(data) > self.budget or len(self._live) >= MAX_ENTRIES):
                oldest = next(iter(self._live))
                self._remove(oldest, self._live[oldest])
                # Removed, replaced or gone: either way it no longer counts as this cache's entry.
                self._forget(oldest)
            if self._used + len(data) > self.budget:
                return False
            temporary = f'.p-{secrets.token_hex(16)}.tmp'
            try:
                out = _open_at(temporary, CREATE_FLAGS, self._fd)
            except OSError:
                return False
            pending = _Receipt(*_identity(os.fstat(out)))
            try:
                return self._publish(name, temporary, out, pending, data)
            except OSError:
                # No space or a failed write: the receipted temporary is removed, the cache stays usable.
                self._remove(temporary, pending)
                return False
            except Unavailable:
                # The journal cannot hold receipts: stop caching rather than publish unreceipted files.
                self._remove(temporary, pending)
                self._disable()
                return False

    def _publish(self, name, temporary, out, pending, data):
        try:
            self._append(b'T %s %d %d\n' % (temporary.encode(), pending.device, pending.inode))
            view = memoryview(data)
            while view:
                view = view[os.write(out, view):]
            os.fsync(out)
            info = os.fstat(out)
        finally:
            os.close(out)
        receipt = _Receipt(info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns)
        self._append(b'P %s %s %d %d %d %d\n' % (name.encode(), temporary.encode(), receipt.device, receipt.inode,
                                                receipt.size, receipt.mtime))
        try:
            os.link(temporary, name, src_dir_fd=self._fd, dst_dir_fd=self._fd, follow_symlinks=False)
            linked = True
        except FileExistsError:
            # Never replace an existing name: the preview is simply not kept.
            linked = False
        finally:
            self._remove(temporary, receipt)
        if linked:
            try:
                linked = receipt.matches(os.stat(name, dir_fd=self._fd, follow_symlinks=False))
            except OSError:
                linked = False
        if linked:
            self._live[name] = receipt
            self._used += receipt.size
        if os.fstat(self._journals[self._active]).st_size > COMPACT_BYTES:
            self._compact()
        return linked

    def purge(self):
        """Engine start: remove every receipted, unchanged preview from earlier engines."""
        with self._lock:
            try:
                self._verify()
                rows = self._receipts()
            except (OSError, Unavailable):
                return
            identities = {}
            for names, receipt, _ in rows:
                identities.setdefault((receipt.device, receipt.inode), []).append((names, receipt))
            try:
                with os.scandir(self._fd) as entries:
                    candidates = []
                    for index, entry in enumerate(entries):
                        if index >= SCAN_MAX:
                            break
                        if ENTRY.match(entry.name) or TEMPORARY.match(entry.name) or QUARANTINE.match(entry.name):
                            candidates.append(entry.name)
            except OSError:
                return
            for name in candidates:
                try:
                    info = os.stat(name, dir_fd=self._fd, follow_symlinks=False)
                except OSError:
                    continue
                for names, receipt in identities.get(_identity(info), ()):
                    # A receipt covers its own names, or a random quarantine name left by an interrupted removal.
                    if (name in names or (QUARANTINE.match(name) and receipt.size is not None)) and receipt.matches(info):
                        self._remove(name, receipt)
                        break
            self._live.clear()
            self._used = 0
            try:
                self._compact()
            except OSError:
                self._disable()
