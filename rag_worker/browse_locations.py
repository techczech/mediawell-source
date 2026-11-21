"""Engine-lifetime folder grants, opaque item references and incremental discovery.

A grant binds one real folder (no link anywhere in its path) to this engine instance. It
lives in memory only: an engine restart, project switch or runtime switch revokes it.
Discovery is metadata only: it opens directories and reads their entries' no-follow stat.
It never opens, hashes, decodes or probes a file, writes nothing and touches no catalogue.
Item identities are random, issued once per discovered file, and never derived from a
name, index or path; a cursor is bound to its location and this engine.

Discovery is progressive without a total cap: one run records at most DISCOVERY_BATCH new
items, then pauses (`limitReached`) with its frontier and the names already recorded from a
partly listed folder retained. Asking for the page that reaches the end of the found items,
or resume, continues the next batch from exactly there: earlier items keep their identities
and append order, and nothing is recorded twice or skipped. A person's stop is not
continued by paging; only resume continues it. A page's demand continues only the very
batch pause it observed: the check and the start of the next run happen under the same
locks, and every stop or run start advances the location's generation, so a demand
computed before a stop (or before another run) starts nothing.
"""
from collections import OrderedDict, deque
import json
import hmac
import os
import re
import secrets
import stat
import threading
import time

from .browse_documents import DERIVE_SUFFIXES, document_format, has_sql_name
from .source_handles import RootBinding, SourceRefused, absolute_parts, valid_name

ID = re.compile(r'^[0-9a-f]{32}$')
REVISION = re.compile(r'^[0-9a-f]{64}$')
CURSOR = re.compile(r'^[0-9a-f]{40}$')
PAGE_DEFAULT, PAGE_MAX = 100, 250
# Serialised page budget, below the 4 MiB browse response ceiling.
PAGE_BYTES = 3 * 1024 * 1024
MAX_LOCATIONS = 8
# Grants a vault re-establishes on open have their own pool, so opening a vault can neither fill
# nor be blocked by the eight folders a window opens by hand. It bounds the same things: one held
# descriptor and one retained inventory each. Main caps a vault at this many folders.
MAX_VAULT_LOCATIONS = 64
# Cancelled vault grant operations kept, so an admission that arrives late is refused. Oldest
# forgotten first: several full vaults' worth, and each entry is one 32-character id. Only for ids
# not in flight: an id still binding keeps its cancellation in `_binding` until it has finished.
MAX_CANCELLED_GRANTS = 256
# Vault grants binding at once. Main binds one at a time, so more are stuck on a disk that stopped
# answering, each holding a worker thread for as long as that lasts; a cancel frees none of them.
MAX_BINDING_GRANTS = 8
# New items one discovery run records before pausing for the consumer (not a total limit).
DISCOVERY_BATCH = 100_000
MAX_DEPTH = 64
DISCOVERY_WORKERS = 2

IMAGE = {'.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.tif', '.tiff', '.heic', '.heif'}   # HEIC/HEIF previews come through sips (browse_sources)
AUDIO = {'.mp3', '.wav', '.m4a', '.flac', '.ogg', '.aac'}
VIDEO = {'.mp4', '.mov', '.mkv', '.webm', '.m4v', '.avi'}
TEXT = {'.txt', '.md', '.vtt', '.srt'}
# Listed so a person can see them; of these all but `.pages` have a reader (browse_documents, document_derived).
# Plain text and Markdown stay kind 'text' and are read by the same document screen. `.sql` is neither.
DOCUMENT = {'.pdf', '.doc', '.docx', '.pages', '.odt', '.rtf', *DERIVE_SUFFIXES}


def kind_of(name):
    if has_sql_name(name):
        return 'unsupported'
    suffix = os.path.splitext(name)[1].lower()
    if document_format(name) == 'html':
        return 'document'
    for kind, suffixes in (('image', IMAGE), ('audio', AUDIO), ('video', VIDEO), ('text', TEXT), ('document', DOCUMENT)):
        if suffix in suffixes:
            return kind
    return 'unsupported'


class BrowseError(Exception):
    """A fixed, path-free refusal with its HTTP status."""

    def __init__(self, status, detail):
        super().__init__(detail)
        self.status, self.detail = status, detail


UNKNOWN = (404, 'This folder or item is not open in MultiWell. Open the folder again.')
REFUSALS = {
    'missing': (404, 'The source is no longer available. Check the folder, then open it again.'),
    'changed': (409, 'The source changed since it was listed. Open the folder again to refresh it.'),
    'unreadable': (409, 'The source cannot be read safely. Links and special files are not opened.'),
    'unavailable': (409, 'The folder is unavailable or was replaced. Open it again.'),
    'too-large': (413, 'The source exceeds the size MultiWell reads for this view.'),
    'unsupported': (415, 'This file kind is not supported for this view.'),
    'not-media': (415, 'This file is not a supported picture, sound or video, so MultiWell does not read it.'),
    'not-pdf': (415, 'This file is not a PDF, so MultiWell does not read it.'),
    'sql': (415, 'This file is a database dump, which MultiWell does not read.'),
    'no-sandbox': (503, 'MultiWell cannot read Word, RTF and ODT files safely on this computer.'),
    'not-text': (415, 'This file does not hold text, so MultiWell does not read it.'),
    'not-document': (415, 'This file is not the kind of document its name says, so MultiWell does not read it.'),
    'document-unreadable': (422, 'This document could not be read. It may be damaged. The original is unchanged.'),
    'timeout': (422, 'This document took too long to read. The original is unchanged.'),
    'no-converter': (503, 'MultiWell cannot read Word, RTF and ODT files on this computer.'),
    'too-much-memory': (422, 'This document needed more memory than MultiWell allows a conversion, so it was stopped. The original is unchanged.'),
    'memory-unwatched': (503, 'MultiWell could not watch how much memory this conversion was using, so it stopped it. The original is unchanged.'),
    'busy': (429, 'MultiWell is reading other documents. Try again shortly.'),
    'wrong-kind': (415, 'This file holds a different kind of media than its name says, so MultiWell does not read it.'),
    'unconfirmed': (415, 'MultiWell could not confirm whether this file holds sound or video, so it does not read it.'),
    'cancelled': (409, 'The operation was cancelled.'),
}


def refusal(reason):
    return BrowseError(*REFUSALS.get(reason, REFUSALS['unreadable']))


class _Item:
    __slots__ = ('id', 'names', 'ancestors', 'kind', 'size', 'revision', 'width', 'height', 'preview')

    def __init__(self, names, ancestors, size, revision):
        self.id = secrets.token_hex(16)
        self.names, self.ancestors = names, ancestors
        self.kind, self.size, self.revision = kind_of(names[-1]), size, revision
        self.width = self.height = None
        self.preview = 'not-prepared' if self.kind == 'image' else 'unsupported'

    @property
    def name(self):
        return self.names[-1]

    @property
    def folder(self):
        return '/'.join(self.names[:-1])


class _Location:
    def __init__(self, registry, root, pool='window', operation=None):
        self.id = secrets.token_hex(16)
        self.registry, self.root, self.pool, self.operation = registry, root, pool, operation
        self.lock = threading.Lock()
        self.items, self.order = {}, []
        # Directories still to list: names below the root, their recorded identities, depth, and
        # for a folder whose listing was interrupted the entry names already handled in it.
        self.frontier = deque([((), (), 0, None)])
        # 'batch' while paused after a full discovery batch; continued on demand or by resume.
        self.discovery, self.paused, self.revoked = 'running', None, False
        self.found_bytes = self.skipped = self.batch = 0
        # Advanced by every stop and every run start: a demand continues only the pause it saw.
        self.generation = 0
        self.cancel = threading.Event()
        self.worker = None
        # For a folder of a vault: (vault id, folder id). Main sends these with the grant; see `vault_record_of`.
        self.vault = None
        self.sidecars = False


def _operation_id(value):
    return isinstance(value, str) and ID.fullmatch(value) is not None


def _display(parts):
    path = '/' + '/'.join(parts)
    home = os.environ.get('HOME', '')
    if home and absolute_parts(home) and (path == home or path.startswith(home + '/')):
        return '~' + path[len(home):]
    return path


class LocationRegistry:
    def __init__(self, *, import_root=None, max_locations=MAX_LOCATIONS, max_vault_locations=MAX_VAULT_LOCATIONS,
                 batch_items=DISCOVERY_BATCH, max_depth=MAX_DEPTH):
        self.epoch = secrets.token_hex(16)
        self._key = secrets.token_bytes(32)
        self._import_root = import_root
        self._limits = {'window': max_locations, 'vault': max_vault_locations}
        self._batch_items, self._max_depth = batch_items, max_depth
        self._locations = {}
        self._cancelled = OrderedDict()
        # Operation id -> cancelled, from the first admission check until that grant has ended.
        self._binding = {}
        # Vault id -> where main last said its record folder is ({path, device, inode}).
        self._records = {}
        self._lock = threading.Lock()
        self._closed = False
        self._slots = threading.BoundedSemaphore(DISCOVERY_WORKERS)

    # Grants (main-process control group only) ------------------------------------------
    def _full(self, pool):
        """Called with the registry lock held."""
        return sum(1 for location in self._locations.values() if location.pool == pool) >= self._limits[pool]

    def _admission(self, pool, operation):
        """Why this grant cannot be admitted now, or None. Called with the registry lock held."""
        if self._closed:
            return BrowseError(503, 'MultiWell is closing.')
        if operation is not None and (operation in self._cancelled or any(
                location.operation == operation for location in self._locations.values())):
            return refusal('cancelled')
        if self._full(pool):
            return BrowseError(409, 'Close a browsed folder before opening another.')
        return None

    def _start_binding(self, operation):
        """Claims this grant's place in flight, or says why not. Called with the registry lock held."""
        if operation is None:
            return None
        if operation in self._binding:
            return refusal('cancelled')
        if len(self._binding) >= MAX_BINDING_GRANTS:
            return BrowseError(429, 'MultiWell is waiting for a folder to answer. Try again in a moment.')
        self._binding[operation] = False
        return None

    def _end_binding(self, operation):
        """A finished grant leaves flight; if cancelled on the way, its id joins the history."""
        if operation is None:
            return
        with self._lock:
            if self._binding.pop(operation):
                self._remember_cancelled(operation)

    def _remember_cancelled(self, operation):
        """Called with the registry lock held."""
        self._cancelled[operation] = True
        while len(self._cancelled) > MAX_CANCELLED_GRANTS:
            self._cancelled.popitem(last=False)

    def grant(self, path, device, inode, pool='window', operation=None, vault=None, *, sidecars=False):
        """Binds a folder. A vault grant carries main's one-use operation id; no other grant does.
        `vault`, for a vault grant, is {id, folder, record: {path, device, inode}}."""
        if pool not in self._limits or (operation is not None) != (pool == 'vault') or (
                operation is not None and not _operation_id(operation)) or (vault is not None and pool != 'vault'):
            raise BrowseError(422, 'Invalid request. Check the selected values and retry.')
        parts = absolute_parts(path)
        try:
            device, inode = int(device), int(inode)
        except (TypeError, ValueError):
            parts = None
        if parts is None:
            raise BrowseError(409, 'Choose an existing folder without links in its path.')
        if self._import_root is not None:
            owned = absolute_parts(self._import_root)
            if owned is None or tuple(parts[:len(owned)]) != tuple(owned):
                raise BrowseError(409, 'The teaching example opens only its own example folder. Remove the example to browse your media.')
        with self._lock:
            refused = self._admission(pool, operation) or self._start_binding(operation)
        if refused is not None:
            raise refused
        try:
            try:
                root = RootBinding(path, self._key, device, inode)
            except SourceRefused:
                raise BrowseError(409, 'Choose an existing folder without links in its path.') from None
            location = _Location(self, root, pool, operation)
            location.vault = (vault['id'], vault['folder']) if vault else None
            location.sidecars = sidecars
            with self._lock:
                refused = refusal('cancelled') if self._binding.get(operation) else self._admission(pool, operation)
                if refused is not None:
                    root.close()
                    raise refused
                self._locations[location.id] = location
                if vault:
                    self._records[vault['id']] = vault['record']
                with location.lock:
                    cancel = self._running(location)
                self._launch(location, cancel)
        finally:
            self._end_binding(operation)
        return self.state(location.id)

    def set_vault_record(self, vault_id, record):
        """The vault's record folder moved. Work already running keeps the one it opened."""
        with self._lock:
            self._records[vault_id] = record

    def vault_record_of(self, location):
        """(vault id, folder id, record place) of a vault's folder; None for a folder opened by hand."""
        if location.vault is None:
            return None
        with self._lock:
            record = self._records.get(location.vault[0])
        return None if record is None else (*location.vault, record)

    def revoke(self, location_id):
        with self._lock:
            location = self._locations.pop(location_id, None) if isinstance(location_id, str) else None
        if location is None:
            raise BrowseError(*UNKNOWN)
        self._retire(location)
        return {'locationId': location.id, 'revoked': True}

    def cancel_grant(self, operation):
        """Main gave up waiting for this vault grant. Admission and cancellation are ordered by the
        registry lock: a grant still binding is marked and refused when it returns, however long
        that takes, one not yet arrived is refused from the history, and one already admitted is
        revoked here. Returns the revoked location's id, or None. Repeating a cancel is harmless."""
        if not _operation_id(operation):
            raise BrowseError(422, 'Invalid request. Check the selected values and retry.')
        with self._lock:
            location = next((held for held in self._locations.values() if held.operation == operation), None)
            if location is not None:
                del self._locations[location.id]
            if operation in self._binding:
                self._binding[operation] = True
            else:
                self._remember_cancelled(operation)
        if location is None:
            return None
        self._retire(location)
        return location.id

    def _retire(self, location):
        with location.lock:
            location.revoked = True
            location.cancel.set()
        location.root.close()

    def close(self, timeout=1.0):
        """Revokes every grant. Never waits beyond `timeout` for a blocked filesystem call."""
        with self._lock:
            self._closed = True
            locations = list(self._locations.values())
            self._locations.clear()
        for location in locations:
            self._retire(location)
        deadline = time.monotonic() + timeout
        for location in locations:
            worker = location.worker
            if worker is not None:
                worker.join(max(0.0, deadline - time.monotonic()))

    # Lookup ------------------------------------------------------------------------------
    def _location(self, location_id):
        if not isinstance(location_id, str) or not ID.match(location_id):
            raise BrowseError(*UNKNOWN)
        with self._lock:
            location = self._locations.get(location_id)
        if location is None:
            raise BrowseError(*UNKNOWN)
        return location

    def resolve(self, location_id, item_id, revision):
        location = self._location(location_id)
        if not isinstance(item_id, str) or not ID.match(item_id):
            raise BrowseError(*UNKNOWN)
        with location.lock:
            item = location.items.get(item_id)
        if item is None:
            raise BrowseError(*UNKNOWN)
        if not isinstance(revision, str) or not REVISION.match(revision) or not hmac.compare_digest(revision, item.revision):
            raise refusal('changed')
        return location, item

    def ensure_granted(self, location_id):
        """Raises unless the grant is live, judged under the locks revocation takes.

        `revoke` and `close` unregister the location under `self._lock` and then set
        `location.revoked` under `location.lock` before they return. This check takes the same
        locks, so it is ordered against them: a check that starts after revocation has returned
        always refuses; one that passed was ordered before the revocation.
        """
        with self._lock:
            location = self._locations.get(location_id) if isinstance(location_id, str) else None
        if location is None:
            raise BrowseError(*UNKNOWN)
        with location.lock:
            if location.revoked:
                raise BrowseError(*UNKNOWN)

    def open_source(self, location_id, item_id, revision):
        """The checked source handle for an issued reference; the shared adapter for consumers."""
        location, item = self.resolve(location_id, item_id, revision)
        try:
            return location.root.open_item(item.names, item.revision, item.ancestors)
        except SourceRefused as error:
            raise refusal(error.reason) from None

    # Discovery state ---------------------------------------------------------------------
    def state(self, location_id):
        location = self._location(location_id)
        with location.lock:
            return {'locationId': location.id, 'engineEpoch': self.epoch, 'name': location.root.name,
                    'displayPath': _display(location.root.parts), 'discovery': location.discovery,
                    'inventoryComplete': location.discovery == 'complete', 'foundCount': len(location.order),
                    'foundBytes': location.found_bytes, 'skipped': location.skipped,
                    'limitReached': location.paused == 'batch'}

    def availability(self, location_id):
        """A checked answer to "is the granted folder still there": the granted path must still
        name the bound folder. Walks directory names only; no file is opened, listed, hashed
        or read, and discovery's metadata state is not consulted as proof."""
        location = self._location(location_id)
        try:
            location.root.verify()
            root = 'available'
        except SourceRefused:
            root = 'unavailable'
        return {'locationId': location.id, 'engineEpoch': self.epoch, 'root': root}

    def page(self, location_id, cursor=None, limit=PAGE_DEFAULT):
        location = self._location(location_id)
        if not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= PAGE_MAX:
            raise BrowseError(422, 'Ask for between 1 and 250 items.')
        start = 0
        if cursor is not None:
            if not isinstance(cursor, str) or not CURSOR.match(cursor):
                raise BrowseError(422, 'This list position is not valid for this folder. Start again.')
            start = int(cursor[:8], 16)
            if not hmac.compare_digest(cursor, self._cursor(location, start)):
                raise BrowseError(422, 'This list position is not valid for this folder. Start again.')
        with location.lock:
            if start > len(location.order):
                raise BrowseError(422, 'This list position is not valid for this folder. Start again.')
            # Fewer items than asked when their serialised size reaches the page budget
            # (deep, long or heavily escaped names); the cursor continues after the last one.
            items, used = [], 0
            for item_id in location.order[start:start + limit]:
                row = self.public(location, location.items[item_id])
                size = len(json.dumps(row, ensure_ascii=False, separators=(',', ':')).encode())
                if items and used + size > PAGE_BYTES:
                    break
                items.append(row)
                used += size
            end, total, finished = start + len(items), len(location.order), location.discovery == 'complete'
            demand = end >= total and location.discovery == 'stopped' and location.paused == 'batch'
            generation = location.generation
        if demand:
            # The consumer reached the end of a paused batch: discover the next one, unless a
            # stop or another run has happened since (rechecked where the run is admitted).
            self._continue(location, demand=generation)
        with location.lock:
            state, finished = location.discovery, location.discovery == 'complete'
            total = len(location.order)
        return {'locationId': location.id, 'engineEpoch': self.epoch, 'items': items,
                'cursor': None if finished and end >= total else self._cursor(location, end),
                'foundCount': total, 'discovery': state, 'inventoryComplete': finished}

    def cache_key(self, item, representation):
        """Derived-file key: the item's observed revision plus representation parameters."""
        return hmac.new(self._key, f'representation:{item.revision}:{representation}'.encode(), 'sha256').hexdigest()

    def _cursor(self, location, sequence):
        mac = hmac.new(self._key, f'cursor:{location.id}:{sequence}'.encode(), 'sha256').hexdigest()[:32]
        return f'{sequence:08x}{mac}'

    def public(self, location, item, availability='available'):
        return {'locationId': location.id, 'itemId': item.id, 'revision': item.revision, 'name': item.name,
                'folder': item.folder, 'kind': item.kind, 'availability': availability, 'sizeBytes': item.size,
                'width': item.width, 'height': item.height, 'duration': None, 'catalogueId': None,
                'previewState': item.preview}

    def stop(self, location_id):
        location = self._location(location_id)
        with location.lock:
            # A person's stop: paging to the end no longer continues it; resume does. Any
            # demand computed before this stop is void.
            location.paused = None
            location.generation += 1
            if location.discovery == 'running':
                location.discovery = 'stopping'
                location.cancel.set()
        return self.state(location_id)

    def resume(self, location_id):
        location = self._location(location_id)
        with self._lock:
            if self._closed:
                raise BrowseError(503, 'MultiWell is closing.')
        self._continue(location)
        return self.state(location_id)

    def _continue(self, location, demand=None):
        """Starts the next run: explicitly (resume) or for a page's `demand`, the generation of
        the batch pause it observed. Admission is checked and the run committed under the
        registry and location locks together, so a concurrent stop or close cannot interleave."""
        with self._lock:
            if self._closed:
                return
            with location.lock:
                if location.discovery not in ('stopped', 'failed') or location.revoked or not location.frontier:
                    return
                if demand is not None and (location.discovery != 'stopped' or location.paused != 'batch'
                                           or location.generation != demand):
                    return
                cancel = self._running(location)
            self._launch(location, cancel)

    # Discovery worker --------------------------------------------------------------------
    def _running(self, location):
        """Marks a new run; called with the location lock held. Returns its cancel event."""
        location.cancel = threading.Event()
        location.discovery, location.paused, location.batch = 'running', None, 0
        location.generation += 1
        return location.cancel

    def _launch(self, location, cancel):
        """Called with the registry lock held, so no worker starts after close()."""
        worker = threading.Thread(target=self._discover, args=(location, cancel), name='mediawell-browse-discovery', daemon=True)
        location.worker = worker
        worker.start()

    def _discover(self, location, cancel):
        outcome = 'failed'
        acquired = False
        try:
            while not cancel.is_set():
                if self._slots.acquire(timeout=0.1):
                    acquired = True
                    break
            if acquired:
                outcome = self._walk(location, cancel)
            else:
                outcome = 'stopped'
        except Exception:
            outcome = 'failed'
        finally:
            if acquired:
                self._slots.release()
            with location.lock:
                if not location.revoked:
                    location.discovery = outcome

    def _walk(self, location, cancel):
        while True:
            if cancel.is_set():
                return 'stopped'
            with location.lock:
                if not location.frontier:
                    return 'complete'
                names, identities, depth, handled = location.frontier.popleft()
            try:
                directory = location.root.open_directory(names, identities)
            except SourceRefused as error:
                if not names or error.reason == 'unavailable':
                    with location.lock:
                        location.frontier.appendleft((names, identities, depth, handled))
                    return 'failed'
                with location.lock:
                    location.skipped += 1
                continue
            # Names in this folder already recorded (or counted as skipped) by an earlier run.
            handled = set(handled) if handled else set()
            finished = full = False
            try:
                with os.scandir(directory) as entries:
                    for entry in entries:
                        if cancel.is_set():
                            break
                        if entry.name in handled:
                            continue
                        if not self._entry(location, entry, names, identities, depth):
                            full = True
                            break
                        handled.add(entry.name)
                    else:
                        finished = True
            except OSError:
                finished = True
                with location.lock:
                    location.skipped += 1
            finally:
                os.close(directory)
            if not finished:
                # Continued later from this folder; its handled names are skipped then.
                with location.lock:
                    location.frontier.appendleft((names, identities, depth, frozenset(handled)))
                    if full and not cancel.is_set():
                        location.paused = 'batch'
                return 'stopped'

    def _entry(self, location, entry, names, identities, depth):
        """Records one directory entry; False (entry not recorded) once this run's batch is full."""
        name = entry.name
        if name.startswith('.'):
            return True
        if not valid_name(name):
            with location.lock:
                location.skipped += 1
            return True
        try:
            info = entry.stat(follow_symlinks=False)
        except OSError:
            with location.lock:
                location.skipped += 1
            return True
        child = names + (name,)
        with location.lock:
            if stat.S_ISDIR(info.st_mode):
                if depth + 1 > self._max_depth:
                    location.skipped += 1
                else:
                    location.frontier.append((child, identities + ((info.st_dev, info.st_ino),), depth + 1, None))
                return True
            if not stat.S_ISREG(info.st_mode):
                location.skipped += 1
                return True
            if location.sidecars:
                from .vault_record import is_sidecar
                if is_sidecar(name):
                    return True
            if location.batch >= self._batch_items:
                return False
            item = _Item(child, identities, info.st_size, location.root.revision(info))
            location.items[item.id] = item
            location.order.append(item.id)
            location.found_bytes += info.st_size
            location.batch += 1
        return True
