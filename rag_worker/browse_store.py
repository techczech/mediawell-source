"""Descriptor-bound, append-only remembered workspace storage.

No deletion or replacement of existing names, including failed publications. Each small
manifest generation is published with an exclusive hard link after fsync. Readers see
only complete generations. Immutable inventory pages are shared by view generations.
Retained files (including crash remnants and unknown regular files) consume the budget;
unknown nested entries refuse writes. Exhaustion refuses publication, never prunes files.
Hashes check bytes, not ownership and never authorise deletion. No source paths are opened.
"""
import hashlib
import hmac
import json
import os
import re
import secrets
import stat
import threading

from .browse_locations import BrowseError
from .source_handles import DIR_FLAGS, FILE_FLAGS, absolute_parts

NAME = re.compile(r'^[0-9a-f]{32}$')
KEY = re.compile(r'^[0-9a-f]{64}$')
MANIFEST = re.compile(r'^manifest-([0-9a-f]{32})-([0-9]{12})$')
MAX_ENTRIES = 8192
MAX_RECORD = 4 * 1024 * 1024
PAGE_ITEMS = 250
REFUSED = 'Remembered workspace storage is unavailable or full. Existing files were preserved; browsing can continue without saving.'


def _identity(value):
    return value.st_dev, value.st_ino


def _receipt(value):
    return (*_identity(value), value.st_uid, stat.S_IMODE(value.st_mode))


def _file_receipt(value):
    return (*_receipt(value), value.st_size, value.st_mtime_ns, value.st_ctime_ns)


def _invalid_constant(value):
    raise ValueError('non-finite JSON constant')


def _decode(value):
    return json.loads(value, parse_constant=_invalid_constant)


def _json(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode()


class BrowseStore:
    def __init__(self, project, *, metadata_budget=64 * 1024 * 1024, cache_budget=512 * 1024 * 1024):
        self._lock = threading.RLock()
        self._fds, self._chain = [], []
        self.metadata_budget, self.cache_budget = metadata_budget, cache_budget
        self._closed = False
        parts = absolute_parts(project)
        if parts is None:
            raise BrowseError(409, REFUSED)
        try:
            fd = os.open('/', DIR_FLAGS)
            self._fds.append(fd)
            for index, part in enumerate(parts):
                parent = fd
                fd = os.open(part, DIR_FLAGS, dir_fd=parent)
                self._fds.append(fd)
                value = os.fstat(fd)
                # Shared system ancestors may be root owned; the project itself is private.
                if index == len(parts) - 1:
                    self._private(value, directory=True)
                self._chain.append((parent, part, fd, _receipt(value)))
            parent = fd
            try:
                os.mkdir('browse-workspaces', 0o700, dir_fd=parent)
                os.fsync(parent)
            except FileExistsError:
                pass
            fd = os.open('browse-workspaces', DIR_FLAGS, dir_fd=parent)
            self._fds.append(fd)
            value = os.fstat(fd)
            self._private(value, directory=True)
            self._chain.append((parent, 'browse-workspaces', fd, _receipt(value)))
            self._fd = fd
            self._verify()
        except (OSError, ValueError):
            self.close()
            raise BrowseError(409, REFUSED) from None

    @staticmethod
    def _private(value, *, directory=False):
        mode = stat.S_ISDIR if directory else stat.S_ISREG
        if not mode(value.st_mode) or value.st_uid != os.getuid() or value.st_mode & 0o077:
            raise ValueError('private entry required')

    def _verify(self):
        if self._closed:
            raise ValueError('closed')
        for index, (parent, name, fd, receipt) in enumerate(self._chain):
            before = os.stat(name, dir_fd=parent, follow_symlinks=False)
            current = os.fstat(fd)
            if not stat.S_ISDIR(before.st_mode) or _receipt(before) != receipt or _receipt(current) != receipt:
                raise ValueError('replaced ancestor')
            if index >= len(self._chain) - 2:
                self._private(before, directory=True)
                self._private(current, directory=True)

    def close(self):
        self._closed = True
        for fd in reversed(self._fds):
            try:
                os.close(fd)
            except OSError:
                pass
        self._fds = []

    def _usage(self):
        metadata = cache = count = 0
        seen = set()
        with os.scandir(self._fd) as entries:
            for entry in entries:
                count += 1
                if count > MAX_ENTRIES:
                    raise ValueError("entry budget")
                value = entry.stat(follow_symlinks=False)
                self._private(value)
                # A retained pending name and final publication share physical bytes.
                # Count each inode once, including interrupted publications.
                if _identity(value) in seen:
                    continue
                seen.add(_identity(value))
                if entry.name.startswith(('preview-', 'pending-preview-')):
                    cache += max(value.st_size, value.st_blocks * 512)
                else:
                    metadata += max(value.st_size, value.st_blocks * 512)
        self._entry_count = count
        return metadata, cache

    def _read(self, name, limit=MAX_RECORD, *, expected_receipt=None):
        before = os.stat(name, dir_fd=self._fd, follow_symlinks=False)
        self._private(before)
        fd = os.open(name, FILE_FLAGS, dir_fd=self._fd)
        try:
            opened = os.fstat(fd)
            self._private(opened)
            if _identity(opened) != _identity(before) or opened.st_size > limit:
                raise ValueError('replaced or oversized')
            receipt = _file_receipt(opened)
            if expected_receipt is not None and receipt != expected_receipt:
                raise ValueError('changed record')
            data = bytearray()
            while len(data) <= limit:
                block = os.read(fd, min(65536, limit + 1 - len(data)))
                if not block:
                    break
                data.extend(block)
            after = os.fstat(fd)
            if len(data) > limit or receipt != _file_receipt(after):
                raise ValueError('changed record')
            return bytes(data)
        finally:
            os.close(fd)

    def _publish(self, name, data, *, preview=False):
        self._verify()
        metadata, cache = self._usage()
        used, budget = (cache, self.cache_budget) if preview else (metadata, self.metadata_budget)
        space = os.fstatvfs(self._fd)
        unit = max(4096, space.f_frsize)
        reserve = ((len(data) + unit - 1) // unit) * unit
        if self._entry_count + 2 > MAX_ENTRIES or used + reserve > budget or space.f_bavail * space.f_frsize < reserve:
            raise ValueError('retained budget exhausted')
        pending = ('pending-preview-' if preview else 'pending-') + secrets.token_hex(16)
        fd = os.open(pending, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=self._fd)
        try:
            offset = 0
            while offset < len(data):
                count = os.write(fd, data[offset:])
                if count <= 0:
                    raise OSError('short write')
                offset += count
            os.fsync(fd)
            receipt = os.fstat(fd)
            self._verify()
            # link is exclusive: no existing manifest/cache/unknown inode is overwritten.
            os.link(pending, name, src_dir_fd=self._fd, dst_dir_fd=self._fd, follow_symlinks=False)
            published = os.stat(name, dir_fd=self._fd, follow_symlinks=False)
            if _identity(published) != _identity(receipt) or self._read(name, max(MAX_RECORD, len(data))) != data:
                raise ValueError('publication substituted')
            os.fsync(self._fd)
        finally:
            os.close(fd)
        # Keep the pending hard link: unlink cannot preserve an arbitrary substituted inode.

    def _manifests(self):
        latest = {}
        with os.scandir(self._fd) as entries:
            for count, entry in enumerate(entries, 1):
                if count > MAX_ENTRIES:
                    raise ValueError('entry budget')
                name = entry.name
                match = MANIFEST.fullmatch(name)
                if match:
                    workspace, generation = match.groups()
                    if workspace not in latest or name > latest[workspace]:
                        latest[workspace] = name
        return latest

    def _record(self, workspace, names=None):
        if not isinstance(workspace, str) or not NAME.fullmatch(workspace):
            raise ValueError('invalid workspace')
        name = (self._manifests() if names is None else names).get(workspace)
        if name is None:
            raise ValueError('unknown workspace')
        value = _decode(self._read(name, 256 * 1024))
        if not isinstance(value, dict):
            raise ValueError('manifest must be an object')
        if not isinstance(value.get('pages'), list) or len(value['pages']) > 2048:
            raise ValueError('page reference budget')
        value['_generation'] = name.rsplit('-', 1)[1]
        if value.get('version') != 1 or value.get('workspaceId') != workspace or not isinstance(value.get('pages'), list):
            raise ValueError('invalid manifest')
        if any(not isinstance(key, str) or not KEY.fullmatch(key) for key in value['pages']):
            raise ValueError('invalid page references')
        if type(value.get('itemCount')) is not int or not 0 <= value['itemCount'] <= 512000:
            raise ValueError('invalid item count')
        counts = value.get('pageCounts')
        if counts is not None and (not isinstance(counts, list) or len(counts) != len(value['pages'])
                or any(type(n) is not int or not 1 <= n <= PAGE_ITEMS for n in counts)
                or sum(counts) != value['itemCount']):
            raise ValueError('invalid page counts')
        if (not isinstance(value.get('root'), dict) or not isinstance(value.get('view'), dict)
                or not isinstance(value.get('associations'), list)
                or any(not isinstance(link, dict) or not isinstance(link.get('target'), dict)
                       or not isinstance(link.get('text'), dict) for link in value['associations'])):
            raise ValueError('invalid nested manifest')
        generation = value.pop('_generation')
        tag = value.pop('authentication', None)
        if tag is not None:
            key = self._read('workspace-key', 32)
            if len(key) != 32 or not hmac.compare_digest(str(tag), hmac.new(key, _json(value), 'sha256').hexdigest()):
                raise ValueError('manifest authentication failed')
        value['_generation'] = generation
        value['_authenticated'] = tag is not None
        return value

    def _commit(self, record):
        if record.get('_authenticated') is False:
            raise ValueError('legacy records require a new checked save')
        workspace = record['workspaceId']
        names = self._manifests()
        generation = int(names[workspace].rsplit('-', 1)[1]) + 1 if workspace in names else 1
        record = {k:v for k,v in record.items() if k not in ('authentication', '_authenticated', '_generation')}
        try:
            key = self._read('workspace-key', 32)
        except FileNotFoundError:
            key = secrets.token_bytes(32)
            self._publish('workspace-key', key)
        if len(key) != 32:
            raise ValueError('invalid workspace key')
        record['authentication'] = hmac.new(key, _json(record), 'sha256').hexdigest()
        data = _json(record)
        if len(data) > 256 * 1024:
            raise ValueError('manifest too large')
        self._publish(f'manifest-{workspace}-{generation:012d}', data)

    def _guard(self, operation):
        with self._lock:
            try:
                self._verify()
                return operation()
            except (OSError, ValueError, TypeError, KeyError, OverflowError):
                raise BrowseError(409, REFUSED) from None

    def workspace_page(self, offset=0, limit=50):
        def operation():
            if type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= 100:
                raise ValueError('workspace page bounds')
            names = self._manifests()
            identities = sorted(names)
            return ([self._record(workspace, names) for workspace in identities[offset:offset + limit]],
                    offset + limit if offset + limit < len(identities) else None)
        return self._guard(operation)

    def workspaces(self):
        return self.workspace_page()[0]

    def _page_receipt(self, key):
        # The manifest has already checked the key. Never follow a replaced name.
        value = os.stat('page-' + key, dir_fd=self._fd, follow_symlinks=False)
        self._private(value)
        return _file_receipt(value)

    def _page(self, key, *, expected_receipt=None):
        if not isinstance(key, str) or not KEY.fullmatch(key):
            raise ValueError('invalid page')
        data = self._read('page-' + key, expected_receipt=expected_receipt)
        if hashlib.sha256(data).hexdigest() != key:
            raise ValueError('page changed')
        rows = _decode(data)
        if not isinstance(rows, list) or not 1 <= len(rows) <= PAGE_ITEMS or any(not isinstance(row, dict) for row in rows):
            raise ValueError('invalid page')
        return rows

    def load(self, workspace, offset=0, limit=250, generation=None):
        def operation():
            if type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= 250:
                raise ValueError('page bounds')
            record = self._record(workspace)
            if generation is not None and generation != record['_generation']:
                raise ValueError('stale generation')
            items, position = [], 0
            counts = record.get('pageCounts')
            if counts is not None and (len(counts) != len(record['pages']) or any(type(n) is not int or not 1 <= n <= 250 for n in counts) or sum(counts) != record['itemCount']):
                raise ValueError('invalid page counts')
            for index, key in enumerate(record['pages']):
                if counts is not None and position + counts[index] <= offset:
                    position += counts[index]
                    continue
                rows = self._page(key)
                if counts is not None and len(rows) != counts[index]:
                    raise ValueError('page count mismatch')
                if position + len(rows) > offset:
                    items.extend(rows[max(0, offset-position):max(0, offset-position)+limit-len(items)])
                position += len(rows)
                if len(items) == limit:
                    break
            total = record.get('itemCount', position)
            if offset > total:
                raise ValueError('offset beyond inventory')
            end = offset + len(items)
            return {**record, 'items': items, 'nextOffset': end if end < total else None}
        return self._guard(operation)

    def rows(self, workspace):
        offset = 0
        generation = self._guard(lambda: self._record(workspace)['_generation'])
        while True:
            page = self.load(workspace, offset, 250, generation)
            yield from page['items']
            offset = page['nextOffset']
            if offset is None:
                break

    def append(self, workspace, root, rows, expected_generation):
        def operation():
            record = self._record(workspace)
            if record['_generation'] != expected_generation or not record.get('_authenticated'):
                raise ValueError('stale append')
            if not 0 <= len(rows) <= PAGE_ITEMS:
                raise ValueError('append bounds')
            pages = record['pages'][:]
            if rows:
                data = _json(rows)
                if len(data) > MAX_RECORD:
                    raise ValueError('page too large')
                key = hashlib.sha256(data).hexdigest()
                try:
                    existing = self._read('page-' + key)
                    if existing != data:
                        raise ValueError('page collision')
                except FileNotFoundError:
                    self._publish('page-' + key, data)
                pages.append(key)
            self._commit({**record, 'root': root, 'pages': pages,
                          'itemCount': record.get('itemCount', 0) + len(rows),
                          'pageCounts': (record['pageCounts'] if 'pageCounts' in record else [len(self._page(k)) for k in record['pages']]) + ([len(rows)] if rows else [])})
        return self._guard(operation)

    def remember(self, workspace, root, items, associations, view):
        def operation():
            identity = workspace or secrets.token_hex(16)
            if workspace or len(items) > PAGE_ITEMS:
                raise ValueError('use bounded append')
            pages, offset = [], 0
            for start in range(offset, len(items), PAGE_ITEMS):
                data = _json(items[start:start + PAGE_ITEMS])
                if len(data) > MAX_RECORD:
                    raise ValueError('page too large')
                key = hashlib.sha256(data).hexdigest()
                name = 'page-' + key
                try:
                    existing = self._read(name)
                except FileNotFoundError:
                    self._publish(name, data)
                else:
                    if existing != data:
                        raise ValueError('page collision')
                pages.append(key)
            record = {'version': 1, 'workspaceId': identity, 'root': root, 'pages': pages,
                      'associations': associations, 'view': view, 'itemCount': len(items), 'pageCounts': [len(items[i:i+PAGE_ITEMS]) for i in range(0, len(items), PAGE_ITEMS)]}
            self._commit(record)
            return identity
        return self._guard(operation)

    def view(self, workspace, view):
        def operation():
            if len(_json(view)) > 120 * 1024:
                raise ValueError('view too large')
            record = self._record(workspace)
            self._commit({**record, 'view': view})
        return self._guard(operation)

    def preview_put(self, workspace, key, data):
        def operation():
            self._record(workspace)
            if not KEY.fullmatch(key) or not isinstance(data, bytes) or len(data) > 512 * 1024:
                raise ValueError('invalid preview')
            name = f'preview-{workspace}-{key}'
            try:
                return self._read(name, 512 * 1024) == data
            except FileNotFoundError:
                self._publish(name, data, preview=True)
                return True
        try:
            return self._guard(operation)
        except BrowseError:
            return False

    def preview_get(self, workspace, key):
        def operation():
            self._record(workspace)
            if not KEY.fullmatch(key):
                raise ValueError('invalid preview')
            try:
                return self._read(f'preview-{workspace}-{key}', 512 * 1024)
            except FileNotFoundError:
                return None
        return self._guard(operation)
