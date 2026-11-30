"""Read and page the person-made tag membership of a vault's canonical records."""
from collections import Counter
from contextlib import closing, contextmanager
from dataclasses import asdict, dataclass
import hashlib
import json
import os
from pathlib import Path
import re
from threading import Lock
from time import monotonic
from typing import Callable, Iterable
from unicodedata import normalize

from .vault_record import KIND_EXTENSIONS, RebuildProblem, RecordError, RecordStore


PAGE_SIZE = 40
TAG_QUERY_TIMEOUT_SECONDS = 60
_MAX_CACHED_BYTES = 64 * 1024 * 1024
_CURSOR = re.compile(r'[1-9][0-9]{0,17}:[a-f0-9]{64}:[a-f0-9]{64}')


class TagBrowseRefused(Exception):
    """The current vault cannot answer this query."""


class TagBrowseStale(TagBrowseRefused):
    """The view changed before the requested page could be returned."""


class TagBrowseUnavailable(TagBrowseRefused):
    """The canonical record store could not be read."""


class TagBrowseInterrupted(TagBrowseRefused):
    """No result was published because the query was cancelled or ran out of time."""


@dataclass(frozen=True)
class TaggedItem:
    path: str
    kind: str
    work_id: str | None
    tags: tuple[str, ...]


@dataclass(frozen=True)
class TagMembership:
    items: tuple[TaggedItem, ...]
    unreadable: int
    unavailable_folders: tuple[str, ...]


def read_tag_membership(store: RecordStore, members: Iterable[str], *, missing_sidecars: Iterable[str] = (),
                        check: Callable[[], None] = lambda: None) -> TagMembership:
    """Scan an open record store for the folder IDs supplied by trusted vault authority."""
    member_ids = frozenset(members)
    readable_ids = member_ids.difference(missing_sidecars)
    items = []
    unreadable = 0
    try:
        with closing(store.rebuild()) as rows:
            while True:
                check()
                row = next(rows, None)
                if row is None:
                    break
                if isinstance(row, RebuildProblem):
                    if row.record == '.' or row.record.split('/', 1)[0] in readable_ids:
                        unreadable += 1
                    continue
                folder, separator, _ = row.path.partition('/')
                if separator and folder in readable_ids and row.tags:
                    tags = tuple(dict.fromkeys(_tag_identity(tag) for tag in row.tags))
                    items.append(TaggedItem(row.path, row.kind, row.work_id, tags))
    except (OSError, RecordError):
        raise TagBrowseUnavailable('The canonical record store is unavailable.') from None
    membership = TagMembership(tuple(sorted(items, key=lambda item: item.path)), unreadable,
                               tuple(sorted(member_ids.difference(store.folders))))
    check()
    return membership


def page_tags(membership: TagMembership, *, tag: str | None = None, kinds: Iterable[str] | None = None,
              offset: int = 0, limit: int = PAGE_SIZE, check: Callable[[], None] = lambda: None) -> dict:
    """Page one tag from the same read as its counts.

    Totals cover readable records. A null per-folder count means the source was
    not checked and there were no readable matching records to count there.
    """
    _check_page(tag, offset, limit)
    tag = _tag_identity(tag) if tag is not None else None
    selected_kinds = _selected_kinds(kinds)

    unavailable = frozenset(membership.unavailable_folders)
    totals, away_totals, not_checked = Counter(), Counter(), Counter()
    by_kind = dict.fromkeys(KIND_EXTENSIONS, 0)
    matches = []
    for item in membership.items:
        check()
        folder = item.path.split('/', 1)[0]
        totals.update(item.tags)
        here = folder not in unavailable
        if not here:
            away_totals.update(item.tags)
        if tag is None or tag not in item.tags:
            continue
        if here:
            by_kind[item.kind] += 1
            if item.kind in selected_kinds:
                matches.append(item)
        elif item.kind in selected_kinds:
            not_checked[folder] += 1

    end = offset + limit
    return {
        'status': 'incomplete' if membership.unreadable or unavailable else 'complete',
        'recordProblems': membership.unreadable,
        'unavailableFolders': list(membership.unavailable_folders),
        'tags': [{'tag': name, 'total': totals[name], 'notChecked': away_totals[name]} for name in sorted(totals)],
        'byKind': by_kind,
        'matches': len(matches),
        'notChecked': dict.fromkeys(membership.unavailable_folders) | dict(not_checked),
        'items': [{'path': item.path, 'kind': item.kind, 'workId': item.work_id} for item in matches[offset:end]],
        'nextOffset': end if end < len(matches) else None,
    }


def _tag_identity(tag):
    return normalize('NFC', tag.strip())


def _check_page(tag, offset, limit):
    if type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= PAGE_SIZE:
        raise ValueError('Invalid tag page.')
    if tag is not None and not isinstance(tag, str):
        raise ValueError('Invalid tag.')


def _selected_kinds(kinds):
    selected = frozenset(KIND_EXTENSIONS if kinds is None else kinds)
    if not selected or not selected <= KIND_EXTENSIONS.keys():
        raise ValueError('Invalid item kinds.')
    return selected


@dataclass(frozen=True)
class CheckedDirectory:
    """A directory and its identity, supplied by the vault authority."""
    path: str
    device: int
    inode: int

    @property
    def identity(self) -> tuple[int, int]:
        return self.device, self.inode


@dataclass(frozen=True)
class TagFolder:
    id: str
    source: CheckedDirectory | None = None  # a presently granted and available source
    beside: bool = False                     # the canonical record lives alongside the original
    granted_away: bool = False               # the grant still holds while the source is away


@dataclass(frozen=True)
class VaultTagScope:
    """Trusted current selection. Advance generation on switches and access changes, including reopen."""
    vault_id: str
    generation: int
    record: CheckedDirectory | None
    folders: tuple[TagFolder, ...]
    locked: bool = False


class _TagRecordStore(RecordStore):
    readable_members: frozenset[str]
    check_scan: Callable[[], None]

    def _scan(self, fd, prefix, *args, **kwargs):
        self.check_scan()
        if not prefix or prefix[0] in self.readable_members:
            yield from super()._scan(fd, prefix, *args, **kwargs)


    @contextmanager
    def tag_receipt(self, earlier=None):
        # Replay the canonical walk's receipt against freshly checked descriptors on every query.
        with self.watch_receipt_files() as unchanged:
            if earlier is not None:
                self._receipt_stamps.update(earlier)
            yield self._receipt_stamps, unchanged


@dataclass(frozen=True)
class _VerifiedTags:
    vault_key: str
    content_key: str
    membership: TagMembership
    receipt: dict


class _TagCache:
    """Keep one verified membership and its file receipt, with no open directories."""

    def __init__(self):
        self._lock = Lock()
        self._entry = None

    def get(self, vault_key):
        with self._lock:
            if self._entry is not None and self._entry.vault_key != vault_key:
                self._entry = None
            return self._entry

    def discard(self, entry):
        with self._lock:
            if self._entry is entry:
                self._entry = None

    def remember(self, entry):
        with self._lock:
            self._entry = entry


_TAG_CACHE = _TagCache()


def query_vault_tags(current_scope: Callable[[], VaultTagScope | None], *, tag: str | None = None,
                     kinds: Iterable[str] | None = None, cursor: str | None = None,
                     limit: int = PAGE_SIZE, cancelled: Callable[[], bool] = lambda: False,
                     clock: Callable[[], float] = monotonic) -> dict:
    """Read the current vault's person-made tags, reusing verified membership in memory.

    The authority supplies a cheap, live scope lookup. Only current grants contribute tags.
    Only the selection and paging arguments may come from a caller outside that authority.
    A continuation is valid only for the same scope, filters and canonical record receipt.
    Cancellation and the time limit are checked cooperatively between records and during verification.
    """
    deadline = clock() + TAG_QUERY_TIMEOUT_SECONDS
    scope = current_scope()
    if scope is None or scope.locked:
        _TAG_CACHE.get(None)
        raise TagBrowseRefused('The current vault is not open for tag reads.')
    record = scope.record
    if record is None:
        _TAG_CACHE.get(None)
        raise TagBrowseUnavailable('The canonical record store is unavailable.')

    tag = _tag_identity(tag) if isinstance(tag, str) else tag
    selected = _selected_kinds(kinds)
    ordered_kinds = tuple(sorted(selected))
    _check_page(tag, 0, limit)
    vault_key = _digest(asdict(scope))
    scope_key = _digest((vault_key, tag, ordered_kinds, limit))
    offset = 0
    previous = None
    if cursor is not None:
        if not isinstance(cursor, str) or not _CURSOR.fullmatch(cursor):
            raise ValueError('Invalid tag page cursor.')
        start, expected_scope, previous = cursor.split(':')
        if expected_scope != scope_key:
            raise TagBrowseStale('The vault or tag selection changed. Read the tags again.')
        offset = int(start)

    def check_current():
        if current_scope() != scope:
            raise TagBrowseStale('The vault or its access changed. Read the tags again.')
        if cancelled():
            raise TagBrowseInterrupted('The tag query was cancelled.')
        if clock() >= deadline:
            raise TagBrowseInterrupted('The tag query reached its time limit.')

    def page(membership):
        return page_tags(membership, tag=tag, kinds=selected, offset=offset, limit=limit, check=check_current)

    def finish(result, content_key, directories):
        try:
            for directory in directories.values():
                check_current()
                current = os.stat(directory.path)
                if (current.st_dev, current.st_ino) != directory.identity:
                    raise TagBrowseStale('A checked vault directory changed. Read the tags again.')
        except OSError:
            raise TagBrowseStale('A checked vault directory is no longer available.') from None
        next_offset = result.pop('nextOffset')
        result['nextCursor'] = f'{next_offset}:{scope_key}:{content_key}' if next_offset is not None else None
        check_current()
        return result

    available = {folder.id: folder.source for folder in scope.folders if folder.source is not None}
    beside = {folder.id for folder in scope.folders if folder.beside}
    members = frozenset(folder.id for folder in scope.folders if folder.source is not None or folder.granted_away)
    missing_sidecars = beside.difference(available)
    paths = {name: source.path for name, source in available.items()}
    check_current()
    cached = _TAG_CACHE.get(vault_key)
    try:
        store = (_TagRecordStore.for_vault(record.path, paths, beside_folders=beside.intersection(paths))
                 if paths else _TagRecordStore(Path(record.path).resolve(strict=True), None, False, {}))
        store.readable_members = members.difference(missing_sidecars)
        store.check_scan = check_current
    except (OSError, RecordError):
        _TAG_CACHE.discard(cached)
        raise TagBrowseUnavailable('A checked vault directory is unavailable.') from None
    verified = None
    try:
        with closing(store):
            directories = {None: record, **available}
            if any(store.identity_of(name) != directory.identity for name, directory in directories.items()):
                raise TagBrowseStale('A checked vault directory changed. Read the tags again.')
            check_current()

            if cached is not None:
                with store.tag_receipt(cached.receipt) as (_, unchanged):
                    result = page(cached.membership)
                    if unchanged(check_current):
                        verified = cached
                if verified is None:
                    _TAG_CACHE.discard(cached)
                    if previous == cached.content_key:
                        raise TagBrowseStale('The records changed. Read the tags again.')

            if verified is None:
                with store.tag_receipt() as (receipt, unchanged):
                    membership = read_tag_membership(store, members, missing_sidecars=missing_sidecars, check=check_current)
                    content_key, size = _describe_read(membership, receipt, check_current)
                    result = page(membership)
                    if not unchanged(check_current):
                        raise TagBrowseStale('The records changed. Read the tags again.')
                verified = _VerifiedTags(vault_key, content_key, membership, receipt)
            result = finish(result, verified.content_key, directories)
    except TagBrowseStale:
        _TAG_CACHE.discard(cached)
        raise

    if previous is not None and previous != verified.content_key:
        raise TagBrowseStale('The records changed. Read the tags again.')
    if verified is not cached and size <= _MAX_CACHED_BYTES and not verified.membership.unreadable:
        _TAG_CACHE.remember(verified)
    return result


def _describe_read(membership, receipt, check):
    revision = hashlib.sha256()
    size = 0

    def add(value):
        nonlocal size
        check()
        encoded = _json_bytes(value)
        revision.update(encoded)
        # Charge for Python containers, pointers and text as well as the serialised fields.
        size += 512 + 4 * len(encoded)

    add((membership.unreadable, membership.unavailable_folders))
    for item in membership.items:
        add((item.path, item.kind, item.work_id, item.tags))
    for directory, (stamp, records) in receipt.items():
        add((directory, stamp, len(records)))
        for name, before in records.items():
            add((name, before))
    return revision.hexdigest(), size


def _json_bytes(value) -> bytes:
    return json.dumps(value, separators=(',', ':')).encode()


def _digest(value) -> str:
    return hashlib.sha256(_json_bytes(value)).hexdigest()
