"""Explicit saved metadata operations. Saved references never confer source authority."""
import hashlib
import math
import json
import os
import threading
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, StrictStr, ValidationError
from .browse_locations import BrowseError
from .browse_store import BrowseStore, REFUSED
from .source_handles import SourceRefused

ID = r'^[0-9a-f]{32}$'
REV = r'^[0-9a-f]{64}$'
MAX_ENTRIES = 8192
MAX_SNAPSHOT = 3 * 1024 * 1024
PREFIX_CHANGED = 'Saved inventory prefix changed.'
SHA256_BYTES = hashlib.sha256().digest_size


class SavedRef(BaseModel):
    model_config = ConfigDict(extra='forbid')
    locationId: StrictStr = Field(pattern=ID)
    itemId: StrictStr = Field(pattern=ID)
    revision: StrictStr = Field(pattern=REV)


class WorkspaceView(BaseModel):
    model_config = ConfigDict(extra='forbid')
    layout: Literal['grid', 'picture'] = 'grid'
    filter: StrictStr = Field(default='', max_length=512)
    sort: Literal['name-asc', 'name-desc', 'folder', 'name', 'kind'] = 'name-asc'
    selection: list[SavedRef] = Field(default_factory=list, max_length=512)
    anchor: SavedRef | None = None
    active: SavedRef | None = None
    scrollAnchor: SavedRef | None = None
    inspector: Literal['closed', 'details', 'text'] = 'details'
    scrollOffset: int = Field(default=0, ge=0, le=100000000)


class RememberRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    locationId: StrictStr = Field(pattern=ID)
    view: WorkspaceView = Field(default_factory=WorkspaceView)


class ViewRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    view: WorkspaceView


def encoded(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode()


def _fingerprint(values):
    return hashlib.sha256(encoded(list(values))).digest()


class WorkspaceOperations:
    def __init__(self, project, registry, associations):
        self.project, self.registry, self.associations = Path(project), registry, associations
        self._store = None
        self._lock = threading.RLock()
        self._append_pages = {}
        from .browse_recovery import WorkspaceRecovery
        self.recovery = WorkspaceRecovery(self)

    def close(self):
        with self._lock:
            self._append_pages.clear()
            if self._store is not None:
                self._store.close()
                self._store = None

    def _budget(self, store, *, writing=False):
        def check():
            metadata, cache = store._usage()
            reserve = 4 * 1024 * 1024 if writing else 0
            if (store._entry_count + (4 if writing else 0) > MAX_ENTRIES
                    or metadata + reserve > store.metadata_budget or cache > store.cache_budget):
                raise ValueError('retained allocation bound')
        store._guard(check)

    @staticmethod
    def _validate(record):
        try:
            if (not isinstance(record['pages'], list) or len(record['pages']) > 2048
                    or not isinstance(record['root'], dict)
                    or not isinstance(record['root']['name'], str)
                    or type(record['root']['inventoryComplete']) is not bool
                    or not isinstance(record['root']['discovery'], str)
                    or type(record['root']['foundCount']) is not int
                    or not 0 <= record['root']['foundCount'] <= 512000
                    or not isinstance(record['associations'], list)
                    or len(record['associations']) > 4096):
                raise ValueError('manifest schema')
            root = record['root']
            if (not isinstance(root.get('parts'), list)
                    or any(not isinstance(part, str) or not part or part in ('.', '..') or '/' in part or '\x00' in part for part in root['parts'])
                    or any(not isinstance(root.get(key), str) or not root[key] for key in ('device', 'inode', 'engineEpoch', 'locationId'))):
                raise ValueError('root schema')
            for link in record['associations']:
                if not isinstance(link, dict):
                    raise ValueError('association schema')
                SavedRef.model_validate(link['target'])
                SavedRef.model_validate(link['text'])
            previews = record.get('previews', {})
            if not isinstance(previews, dict) or any(not isinstance(k, str) or not isinstance(v, str) for k, v in previews.items()):
                raise ValueError('preview schema')
            WorkspaceView.model_validate(record['view'])
        except (KeyError, TypeError, ValueError, ValidationError):
            raise BrowseError(409, REFUSED) from None
        return record

    @staticmethod
    def _validate_row(row):
        try:
            if not isinstance(row, dict):
                raise ValueError('row schema')
            SavedRef.model_validate({key: row[key] for key in ('locationId', 'itemId', 'revision')})
            if (not isinstance(row.get('name'), str) or not row['name'] or len(row['name']) > 1024
                    or not isinstance(row.get('folder'), str) or len(row['folder']) > 32768
                    or '\x00' in row['name'] or '\x00' in row['folder']):
                raise ValueError('display strings')
            for field, choices in (
                    ('kind', ('image', 'audio', 'video', 'text', 'document', 'unsupported')),
                    ('availability', ('available', 'missing', 'changed', 'unreadable', 'offline')),
                    ('previewState', ('available', 'not-prepared', 'unsupported', 'failed'))):
                if not isinstance(row.get(field), str) or row[field] not in choices:
                    raise ValueError('display enum')
            if type(row.get('sizeBytes')) is not int or row['sizeBytes'] < 0:
                raise ValueError('size')
            for field in ('width', 'height'):
                value = row[field]
                if value is not None and (type(value) is not int or value <= 0):
                    raise ValueError('dimensions')
            duration = row['duration']
            if duration is not None and (type(duration) not in (int, float) or not math.isfinite(duration) or duration < 0):
                raise ValueError('duration')
            catalogue = row['catalogueId']
            if catalogue is not None and (not isinstance(catalogue, str) or not catalogue or len(catalogue) > 128):
                raise ValueError('catalogue reference')
            names = row.get('sourceNames')
            digest = row.get('contentHash')
            if (not isinstance(names, list) or not names
                    or any(not isinstance(n, str) or not n or n in ('.', '..') or '/' in n or '\x00' in n for n in names)
                    or (digest is not None and (not isinstance(digest, str) or len(digest) != 64
                        or any(c not in '0123456789abcdef' for c in digest)))):
                raise ValueError('source mapping schema')
        except (KeyError, TypeError, ValueError, OverflowError):
            raise BrowseError(409, REFUSED) from None
        return row

    def _existing(self):
        # Opening existing metadata is allowed; listing unsaved browsing creates nothing.
        if self._store is None and (self.project / 'browse-workspaces').exists():
            self._store = BrowseStore(str(self.project))
        if self._store is not None:
            self._budget(self._store)
        return self._store

    @staticmethod
    def _check_view(view, rows):
        wanted = {(r.locationId, r.itemId, r.revision) for r in view.selection + ([view.anchor] if view.anchor else []) + ([view.active] if view.active else []) + ([view.scrollAnchor] if view.scrollAnchor else [])}
        checked = (WorkspaceOperations._validate_row(row) for row in rows)
        refs = {(row['locationId'], row['itemId'], row['revision']) for row in checked if (row['locationId'], row['itemId'], row['revision']) in wanted}
        for ref in view.selection + ([view.anchor] if view.anchor else []) + ([view.active] if view.active else []) + ([view.scrollAnchor] if view.scrollAnchor else []):
            if (ref.locationId, ref.itemId, ref.revision) not in refs:
                raise BrowseError(404, 'The selected item does not belong to this workspace.')
        result = view.model_dump()
        if len(encoded(result)) > 120 * 1024:
            raise BrowseError(413, 'Workspace view is too large.')
        return result

    def _checked_page_prefix(self, store, key, count, receipt, same_epoch):
        rows = store._page(key, expected_receipt=receipt)
        if len(rows) != count:
            raise ValueError('page count mismatch')
        for row in rows:
            self._validate_row(row)
        if same_epoch:
            return None, _fingerprint((row['itemId'], row['revision']) for row in rows)
        hashes = [row.get('contentHash') for row in rows]
        if None in hashes:
            raise BrowseError(409, PREFIX_CHANGED)
        # Packed digests allow restart checks to stop at the first changed source.
        return _fingerprint(row['sourceNames'] for row in rows), b''.join(bytes.fromhex(digest) for digest in hashes)

    def _check_append_prefix(self, store, record, location):
        same_epoch = record['root']['engineEpoch'] == self.registry.epoch
        counts = record.get('pageCounts')
        if counts is None:
            # Older manifests have no page boundaries to reuse.
            for index, row in enumerate(store.rows(record['workspaceId'])):
                self._validate_row(row)
                if index >= len(location.order):
                    raise BrowseError(409, PREFIX_CHANGED)
                item = location.items[location.order[index]]
                if same_epoch:
                    matches = (row['itemId'], row['revision']) == (item.id, item.revision)
                else:
                    matches = (row['sourceNames'] == list(item.names)
                               and row.get('contentHash') is not None
                               and self.recovery.capture(location, item)['contentHash'] == row['contentHash'])
                if not matches:
                    raise BrowseError(409, PREFIX_CHANGED)
            return

        if record['itemCount'] > len(location.order):
            raise BrowseError(409, PREFIX_CHANGED)
        # Keep proof digests for one checked prefix only. Readers authenticate the
        # page bytes afresh, and no cached rows can reach display or source access.
        checked, start = {}, 0
        for key, count in zip(record['pages'], counts):
            receipt = store._page_receipt(key)
            stamp = (receipt, count, same_epoch)
            cached = self._append_pages.get(key)
            if cached is None or cached[0] != stamp:
                cached = (stamp, self._checked_page_prefix(store, key, count, receipt, same_epoch))
            expected_names, expected_items = cached[1]
            items = [location.items[item_id] for item_id in location.order[start:start + count]]
            if same_epoch:
                if _fingerprint((item.id, item.revision) for item in items) != expected_items:
                    raise BrowseError(409, PREFIX_CHANGED)
            else:
                # Bind names before opening any source on a fresh grant.
                if _fingerprint(item.names for item in items) != expected_names:
                    raise BrowseError(409, PREFIX_CHANGED)
                for index, item in enumerate(items):
                    digest = self.recovery.capture(location, item)['contentHash']
                    offset = index * SHA256_BYTES
                    if digest is None or bytes.fromhex(digest) != expected_items[offset:offset + SHA256_BYTES]:
                        raise BrowseError(409, PREFIX_CHANGED)
            checked[key] = cached
            start += count
        self._append_pages = checked

    def remember(self, location_id, view, workspace=None):
        with self._lock:
            location = self.registry._location(location_id)
            # Association mutation uses association -> registry -> location lock order.
            with self.associations._lock:
                with location.lock:
                    if location.revoked:
                        raise BrowseError(409, 'The folder is no longer open.')
                    try:
                        location.root.verify()
                    except SourceRefused:
                        raise BrowseError(409, 'The folder changed. Open it again before saving.') from None
                    previous = None
                    start = 0
                    if workspace:
                        store = self._existing()
                        previous = store._guard(lambda: self._validate(store._record(workspace)))
                        if (previous['root']['parts'] != list(location.root.parts)
                                or previous['root']['device'] != str(location.root.identity[0])
                                or previous['root']['inode'] != str(location.root.identity[1])):
                            raise BrowseError(409, 'Append requires the saved folder binding.')
                        start = previous.get('itemCount', previous['root']['foundCount'])
                        store._guard(lambda: self._check_append_prefix(store, previous, location))
                    rows, used = [], 2
                    for key in location.order[start:start + 250]:
                        row = self.registry.public(location, location.items[key])
                        row.update(self.recovery.capture(location, location.items[key]))
                        size = len(encoded(row)) + 1
                        if used + size > 4 * 1024 * 1024:
                            if not rows:
                                raise BrowseError(413, 'A saved row exceeds the page budget.')
                            break
                        used += size
                        rows.append(row)
                    root = {'parts': list(location.root.parts), 'device': str(location.root.identity[0]),
                            'inode': str(location.root.identity[1]), 'name': location.root.name,
                            'engineEpoch': self.registry.epoch, 'locationId': location.id,
                            'inventoryComplete': location.discovery == 'complete' and start + len(rows) == len(location.order),
                            'discovery': location.discovery, 'foundCount': start + len(rows)}
                    links = [{'target': self.associations._ref(*link.target),
                              'text': self.associations._ref(*link.text), 'linkedAt': link.linked_at,
                              'origin': 'associated-source-text', 'remembered': True,
                              'sourceBindingValidationNeeded': True}
                             for link in self.associations._links.values() if link.target[0] == location_id]
                    linked_roots = {}
                    for link in links:
                        linked = self.registry._location(link['text']['locationId'])
                        try:
                            linked.root.verify()
                        except SourceRefused:
                            raise BrowseError(409, 'A linked folder changed. Open it again before saving.') from None
                        linked_roots[linked.id] = {'parts': list(linked.root.parts),
                                                  'device': str(linked.root.identity[0]),
                                                  'inode': str(linked.root.identity[1])}
                    root['linkedRoots'] = linked_roots
                    state = previous['view'] if previous else self._check_view(view, rows)
                    if len(encoded({'root': root, 'associations': links, 'view': state})) > 100 * 1024:
                        raise BrowseError(413, 'Workspace metadata is too large to remember.')
                    if self._store is None:
                        self._store = BrowseStore(str(self.project))
                    self._budget(self._store, writing=True)
                    if previous:
                        root['engineEpoch'] = previous['root']['engineEpoch']
                        self._store.append(workspace, root, rows, previous['_generation'])
                    else:
                        workspace = self._store.remember(None, root, rows, links, state)
                    next_offset = start + len(rows) if start + len(rows) < len(location.order) else None
            return {'workspaceId': workspace, 'remembered': True, 'inventoryNextOffset': next_offset}

    @staticmethod
    def _public(record):
        # Private root parts/binding are retained on disk for future checked relink only.
        return {**{k: record[k] for k in ('workspaceId', 'view', 'associations')},
                'root': {k: record['root'][k] for k in ('name', 'inventoryComplete', 'discovery', 'foundCount')},
                'remembered': True, 'availability': 'offline', 'sourceBindingValidationNeeded': True}

    def list(self, offset=0, limit=50):
        with self._lock:
            store = self._existing()
            records, next_offset = store.workspace_page(offset, limit) if store else ([], None)
            page = [self._public(self._validate(record)) for record in records]
            if len(encoded(page)) > MAX_SNAPSHOT:
                raise BrowseError(413, 'Workspace list is too large. Request fewer entries.')
            return {'workspaces': page, 'nextOffset': next_offset}

    def load(self, workspace, offset=0, limit=250, generation=None):
        with self._lock:
            store = self._existing()
            if store is None:
                raise BrowseError(404, 'This workspace is not saved.')
            store._guard(lambda: self._validate(store._record(workspace)))
            record = store.load(workspace, offset, limit, generation)
            try:
                for row in record['items']:
                    self._validate_row(row)
            except (KeyError, TypeError, ValueError):
                raise BrowseError(409, REFUSED) from None
            items = [{**row, 'availability': 'offline', 'previewState': 'not-prepared',
                      'catalogueId': None, 'remembered': True, 'sourceBindingValidationNeeded': True}
                     for row in record['items']]
            result = {**self._public(record), 'generation': record['_generation'], 'nextOffset': record['nextOffset'], 'items': [{k:v for k,v in row.items() if k not in ('sourceNames', 'contentHash')} for row in items]}
            if len(encoded(result)) > 4 * 1024 * 1024:
                raise BrowseError(413, 'Workspace metadata is too large to load.')
            return result

    def view(self, workspace, view):
        with self._lock:
            self.load(workspace)
            state = self._check_view(view, self._store.rows(workspace))
            self._budget(self._store, writing=True)
            self._store.view(workspace, state)
            return {'workspaceId': workspace, 'view': state, 'remembered': True}
