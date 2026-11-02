"""The index of a vault: one catalogue per vault, opened together in one engine.

Each index has the same layout as the engine's own data folder and lives in the app's data at
`<SESSION_SEARCH_VAULT_INDEXES>/<vault id>/`: never in a record folder or a person's folders.

An index is not yet derived data. Until ticket 23 puts the content into records, an index holding
migrated data is authoritative: its recordings, passages and research exist nowhere else in the
vault, and only `record_items` can be restored from the record. Embeddings stay rebuildable by
reprocessing.

`indexes.using(id)` scopes a block to one index, and every `database()` in that block follows
it. This is for reads (search and catalogue reads). Writing into a vault's index stays one
worker process per index, with its own SESSION_SEARCH_DATA: that keeps the engine's leases
meaning what they say (docs/plans/2026-10-31-mediawell-screen-redesign/
note-22-one-index-per-vault-obstacles.md).
"""
from contextlib import contextmanager
import os
from pathlib import Path
import re
import stat
import threading
from urllib.parse import parse_qs

from .desktop_config import DesktopError
from .storage import database, initialise, scoped_index

ID = re.compile(r'^[0-9a-f]{32}$')
MAX_OPEN = 256  # VAULT_LIMITS.vaults in desktop/mediawell-vaults.mjs
# GET routes that read one catalogue row or its file. `?vault=` names the index they read, and
# on any other route it is refused: a scope that was silently ignored would answer from the wrong
# catalogue.
READ_PREFIXES = ('/api/media/', '/api/images/', '/api/frames/', '/api/recordings/')
RECORD_TABLE = '''CREATE TABLE IF NOT EXISTS record_items (
    path TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, kind TEXT NOT NULL, work_id TEXT,
    tags TEXT NOT NULL, notes TEXT NOT NULL, machine TEXT NOT NULL,
    pending_proposals INTEGER NOT NULL, record TEXT NOT NULL)'''


class VaultNotOpen(Exception):
    """Fixed text only: no path or catalogue content."""


class VaultIndexes:
    def __init__(self, base=None):
        self._base = base
        self._open = {}
        self._lock = threading.Lock()

    def _root(self, vault_id):
        if not isinstance(vault_id, str) or not ID.match(vault_id):
            raise VaultNotOpen('Use a vault identifier issued by MultiWell.')
        base = self._base or os.environ.get('SESSION_SEARCH_VAULT_INDEXES', '')
        if not base or not Path(base).is_absolute():
            raise VaultNotOpen('Vault indexes are unavailable in this engine.')
        return Path(base) / vault_id

    @staticmethod
    def _private_folder(folder):
        """Made if absent. A link, a file, or a folder others can change is refused."""
        folder.mkdir(mode=0o700, exist_ok=True)
        seen = os.lstat(folder)
        if not stat.S_ISDIR(seen.st_mode) or seen.st_uid != os.getuid() or seen.st_mode & 0o022:
            raise VaultNotOpen('This vault index cannot be opened safely.')

    def open(self, vault_id):
        """Open one index beside any others, creating an empty one if this vault has none yet."""
        root = self._root(vault_id)
        with self._lock:
            if vault_id in self._open:
                return root
            if len(self._open) >= MAX_OPEN:
                raise VaultNotOpen('Too many vaults are open.')
            self._private_folder(root.parent)
            self._private_folder(root)
            with scoped_index(vault_id, root):
                initialise()
            self._open[vault_id] = root
        return root

    def close(self, vault_id):
        with self._lock:
            self._open.pop(vault_id, None)

    def opened(self):
        with self._lock:
            return sorted(self._open)

    @contextmanager
    def using(self, vault_id):
        with self._lock:
            root = self._open.get(vault_id)
        if root is None:
            raise VaultNotOpen('This vault is not open.')
        with scoped_index(vault_id, root):
            yield root

    def refresh_record_items(self, vault_id, record_root, source_root):
        """Replace `record_items`, and only that table, in one transaction: on disagreement the
        record wins. Searchable recordings and passages are not touched and cannot be restored
        from here. Returns {'items', 'problems'}. Records are read, never written."""
        from .vault_record import RecordStore
        store = RecordStore.in_folder(record_root, source_root)
        try:
            return self.replace_record_items(vault_id, store)
        finally:
            store.close()

    def replace_record_items(self, vault_id, store):
        """`refresh_record_items` for a store already open."""
        import json
        rows, problems = store.rebuild_all()
        with self.using(vault_id), database() as db:
            db.execute(RECORD_TABLE)
            db.execute('DELETE FROM record_items')
            db.executemany('INSERT INTO record_items VALUES(?,?,?,?,?,?,?,?,?)', [
                (r.path, r.fingerprint, r.kind, r.work_id, json.dumps(list(r.tags), ensure_ascii=False), r.notes,
                 json.dumps(r.machine, ensure_ascii=False, sort_keys=True), r.pending_proposals, r.record) for r in rows])
        return {'items': len(rows), 'problems': len(problems)}

    def record_items(self, vault_id):
        with self.using(vault_id), database() as db:
            db.execute(RECORD_TABLE)
            return [dict(row) for row in db.execute('SELECT * FROM record_items ORDER BY path')]

    def search(self, query, vault_ids, *, mode='combined', recording_id=None, limit=8, dimensions=768, media_kind=None):
        """The existing search, once per named vault. Every hit says its vault. A vault that cannot
        be searched (an incompatible index) is reported and the others still answer; a vault that
        is not open refuses the whole query, since that is a caller's mistake."""
        from .embeddings import search_result
        named = list(dict.fromkeys(vault_ids))
        with self._lock:
            if any(vault_id not in self._open for vault_id in named):
                raise VaultNotOpen('This vault is not open.')
        hits, vaults = [], []
        for order, vault_id in enumerate(named):
            with self.using(vault_id):
                try:
                    found = search_result(query, mode, recording_id, limit, dimensions, media_kind=media_kind)
                except DesktopError as error:
                    vaults.append({'vault_id': vault_id, 'searched': False, 'message': str(error)})
                    continue
            vaults.append({'vault_id': vault_id, 'searched': True, 'coverage': found['coverage']})
            hits += [(order, hit | {'vault_id': vault_id}) for hit in found['hits']]
        # Scores share a scale across vaults: cosine similarity, or reciprocal rank for combined.
        hits.sort(key=lambda pair: (-pair[1]['score'], pair[0], pair[1]['id']))
        return {'hits': [hit for _, hit in hits[:limit]], 'vaults': vaults}


indexes = VaultIndexes()


class VaultScope:
    """Serves a catalogue read from the index a result's own URL names. The scope holds for the
    whole response, so checked playback, which opens its source while streaming, stays in it."""

    def __init__(self, app, registry=None):
        self.app, self.registry = app, registry or indexes

    async def __call__(self, scope, receive, send):
        if scope['type'] != 'http':
            return await self.app(scope, receive, send)
        # Blank values are kept: `?vault=` names a vault, badly, and must not pass as no vault.
        named = parse_qs(scope.get('query_string', b'').decode('latin-1'), keep_blank_values=True).get('vault')
        if named is None:
            return await self.app(scope, receive, send)
        if len(named) != 1 or scope['method'] not in ('GET', 'HEAD') or not scope['path'].startswith(READ_PREFIXES):
            return await self._refuse(send, 400, b'This request cannot name a vault.')
        try:
            context = self.registry.using(named[0])
            context.__enter__()
        except VaultNotOpen:
            return await self._refuse(send, 404, b'Source is unavailable.')
        try:
            await self.app(scope, receive, send)
        finally:
            context.__exit__(None, None, None)

    @staticmethod
    async def _refuse(send, status, body):
        await send({'type': 'http.response.start', 'status': status, 'headers': [(b'content-type', b'text/plain')]})
        await send({'type': 'http.response.body', 'body': body})
