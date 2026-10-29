"""Explicit recovery over fresh native grants; saved IDs are never reader authority."""
import hashlib
import os

from .browse_locations import BrowseError
from .source_handles import SourceRefused


class WorkspaceRecovery:
    def __init__(self, operations):
        self.operations = operations
        self._bindings = {}

    def capture(self, location, item):
        ref = (location.id, item.id, item.revision)
        try:
            with location.root.open_item(item.names, item.revision, item.ancestors) as source:
                digest = source.sha256()
            # A revoke during hashing cannot publish a reusable binding.
            if location.revoked:
                raise BrowseError(409, 'The folder is no longer open.')
            return {'sourceNames': list(item.names), 'contentHash': digest}
        except (BrowseError, SourceRefused):
            return {'sourceNames': list(item.names), 'contentHash': None}

    def record(self, workspace):
        store = self.operations._existing()
        if store is None:
            raise BrowseError(404, 'This workspace is not saved.')
        record = store._guard(lambda: self.operations._validate(store._record(workspace)))
        if not record.get('_authenticated'):
            raise BrowseError(409, 'Save this workspace again before recovering sources.')
        return store, record

    def reopen(self, workspace):
        """Main control only. Path comes from authenticated private metadata."""
        with self.operations._lock:
            _, record = self.record(workspace)
            root = record['root']
            try:
                result = self.operations.registry.grant('/' + '/'.join(root['parts']), root['device'], root['inode'])
            except BrowseError:
                return {'workspaceId': workspace, 'availability': 'offline', 'locationId': None}
            return {'workspaceId': workspace, 'availability': 'checking', 'locationId': result['locationId']}

    def recover(self, workspace, location_id, offset=0, limit=250):
        """location_id must already be native-granted; this operation never grants paths."""
        with self.operations._lock:
            store, record = self.record(workspace)
            if type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= 250:
                raise BrowseError(413, 'Recovery page exceeds its budget.')
            page = store.load(workspace, offset, limit, record['_generation'])
            registry = self.operations.registry
            location = registry._location(location_id)
            bindings = []
            for row in page['items']:
                with location.lock:
                    item = next((i for i in location.items.values() if i.names == tuple(row.get('sourceNames', []))), None)
                if item is None or not row.get('contentHash'):
                    continue
                checked = self.capture(location, item)
                if checked['contentHash'] != row['contentHash']:
                    continue
                ref = {'locationId': location.id, 'itemId': item.id, 'revision': item.revision}
                bindings.append({'saved': {k:row[k] for k in ref}, 'fresh': ref})
            # Validate every fresh reference after all reads and before returning authority.
            for binding in bindings:
                with registry.open_source(*binding['fresh'].values()):
                    pass
            restored = 0
            # Retain only association endpoints, bounded by the manifest association budget.
            endpoints = {tuple(r.values()) for link in record['associations'] for r in (link['target'], link['text'])}
            if len(self._bindings) >= 32:
                self._bindings.clear()
            cache = self._bindings.setdefault((workspace, record['_generation'], location_id), {})
            for binding in bindings:
                saved = binding['saved']
                key = (saved['locationId'], saved['itemId'], saved['revision'])
                if key in endpoints:
                    cache[key] = binding['fresh']
            for link in record['associations']:
                # Cross-folder text remains unavailable until explicitly granted separately.
                target, text = link['target'], link['text']
                if target['locationId'] != text['locationId']:
                    continue
                a = cache.get((target['locationId'], target['itemId'], target['revision']))
                b = cache.get((text['locationId'], text['itemId'], text['revision']))
                if a is None or b is None:
                    continue
                try:
                    for ref in (a, b):
                        with registry.open_source(*ref.values()):
                            pass
                    # Existing publication/read/revoke linearization remains the sole link writer.
                    self.operations.associations.link(tuple(a.values()), tuple(b.values()), True)
                    restored += 1
                except BrowseError:
                    continue

            return {'workspaceId': workspace, 'locationId': location_id, 'bindings': bindings,
                    'nextOffset': page['nextOffset'],
                    'associationsRestored': restored, 'availability': 'available'}

    def preview(self, workspace, item_id, sources, location_id=None):
        """Persist only a requested representation, bound to saved bytes and JPEG bytes."""
        with self.operations._lock:
            store, record = self.record(workspace)
            found = next(((i, r) for i, r in enumerate(store.rows(workspace)) if r['itemId'] == item_id), None)
            row = found[1] if found else None
            if row is None:
                raise BrowseError(404, 'This item is not saved.')
            key = hashlib.sha256((item_id + row['revision']).encode()).hexdigest()
            if location_id is not None:
                recovery = self.recover(workspace, location_id, found[0], 1)
                binding = next(iter(recovery['bindings']), None)
                if binding is None:
                    raise BrowseError(409, 'The saved source could not be verified.')
                ref = binding['fresh']
                data, mime = sources.preview(ref['locationId'], ref['itemId'], ref['revision'])
                # Recheck content after decoding; the representation never confers read access.
                loc, item = self.operations.registry.resolve(*ref.values())
                if self.capture(loc, item)['contentHash'] != row['contentHash'] or mime != 'image/jpeg':
                    raise BrowseError(409, 'The source changed while preparing its preview.')
                envelope = hashlib.sha256(data).digest() + data
                if not store.preview_put(workspace, key, envelope):
                    raise BrowseError(409, 'The saved preview could not be published.')
                record.setdefault('previews', {})[item_id] = hashlib.sha256(envelope).hexdigest()
                store._guard(lambda: store._commit({k:v for k,v in record.items() if k != 'items'}))
            envelope = store.preview_get(workspace, key)
            expected = record.get('previews', {}).get(item_id)
            if envelope is None or not expected or hashlib.sha256(envelope).hexdigest() != expected:
                raise BrowseError(404, 'No verified saved preview is available.')
            data = envelope[32:]
            if hashlib.sha256(data).digest() != envelope[:32] or not data.startswith(b'\xff\xd8'):
                raise BrowseError(409, 'The saved preview changed.')
            return data, 'image/jpeg'
