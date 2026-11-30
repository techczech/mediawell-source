"""The index of a vault: one catalogue per vault, opened together in one engine.

Each index has the same layout as the engine's own data folder and lives in the app's data at
`<SESSION_SEARCH_VAULT_INDEXES>/<vault id>/`: never in a record folder or a person's folders.

An index is not yet derived data. Until ticket 23 puts the content into records, an index holding
migrated data is authoritative: its recordings, passages and research exist nowhere else in the
vault, and only `record_items` can be restored from the record. Embeddings stay rebuildable by
reprocessing: what that costs is in `index_places`, which holds a vault's items as places. `find`
is the search over them, in one vault or several. `find_words` finds exact words, in `exact_text`: a
full-text table made from `record_items`, the places' text and a catalogue's passages, rebuilt from
them whenever they change, so it holds nothing that is not somewhere else.

`indexes.using(id)` scopes a block to one index, and every `database()` in that block follows
it. This is for reads (search and catalogue reads). Writing into a vault's index stays one
worker process per index, with its own SESSION_SEARCH_DATA: that keeps the engine's leases
meaning what they say (docs/plans/2026-10-31-mediawell-screen-redesign/
note-22-one-index-per-vault-obstacles.md).
"""
from contextlib import contextmanager
from dataclasses import dataclass
from itertools import islice, zip_longest
import os
from pathlib import Path
import re
import stat
import threading
import time
from typing import Callable
from urllib.parse import parse_qs
from weakref import WeakValueDictionary

from .desktop_config import DesktopError
from .review_cache import (CACHE_ERRORS, clear_pending_revoke, remember_pending_revoke,
                           revoke_cache, revoke_pending)
from .review_counts import ReviewCounts
from .vault_record import RecordError
from .storage import database, initialise, scoped_index

ID = re.compile(r'^[0-9a-f]{32}$')
MAX_OPEN = 256  # VAULT_LIMITS.vaults in desktop/mediawell-vaults.mjs
CANDIDATES_PER_RESULT = 4   # ranked for each result asked for: some merge, and some have gone from the folders
RECORD_SEEN_TABLE = 'CREATE TABLE IF NOT EXISTS record_seen (record TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime_ns INTEGER NOT NULL, inode INTEGER NOT NULL)'
SYNC_LIMIT = 256            # record files changed since the index read them that are read one by one; more is a whole rewrite
NAME_LIST_LIMIT = 100_000
NAME_SEARCH_SECONDS = 10
REFRESH_WAIT_MS = 2000      # how long a search waits to bring exact words up to date while a worker writes the index
# GET routes that read one catalogue row or its file. `?vault=` names the index they read, and
# on any other route it is refused: a scope that was silently ignored would answer from the wrong
# catalogue.
READ_PREFIXES = ('/api/media/', '/api/images/', '/api/frames/', '/api/recordings/')
RECORD_READING_PROJECTION = 'record-reading-projection-1'
RECORD_TABLE = '''CREATE TABLE IF NOT EXISTS record_items (
    path TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, kind TEXT NOT NULL, work_id TEXT,
    tags TEXT NOT NULL, notes TEXT NOT NULL, machine TEXT NOT NULL,
    pending_proposals INTEGER NOT NULL, record TEXT NOT NULL)'''


def _read_row(store, record):
    """The IndexRow of one record file now, or None if there is none or its content cannot be a record (as `rebuild`
    leaves such a file out). A read that failed (OSError, a closed store) raises: what was known of it is kept."""
    from .vault_record import ContainmentError, CorruptRecord, FutureSchema, UnsupportedKind
    try:
        found = store.load(record[:-3]) if record.endswith('.md') else None
        return None if found is None else found.row(record)
    except (CorruptRecord, FutureSchema, UnsupportedKind, ContainmentError, ValueError):
        return None
    except (OSError, RecordError):
        raise
    except Exception:  # noqa: BLE001 - as `rebuild`: whatever else a record's bytes do, it is not a record
        return None


def _under(record, places):
    """Whether a record path is one of, or inside one of, `places` (record paths or folders; '.' is all of them)."""
    return any(place == '.' or record == place or record.startswith(place + '/') for place in places)


def _record_row(r):
    """An IndexRow as its `record_items` row."""
    import json
    return (r.path, r.fingerprint, r.kind, r.work_id, json.dumps(list(r.tags), ensure_ascii=False), r.notes,
            json.dumps(r.machine | r.readings, ensure_ascii=False, sort_keys=True), r.pending_proposals, r.record)


def _find_names_in(store, vault_id, query, kinds, limit, deadline, live, cancelled):
    from .task_scope import readable
    from .vault_record import Original

    checked = matched = 0
    incomplete = False
    candidates = []
    for visited, item in enumerate(store.originals(cancelled=cancelled)):
        if cancelled() or not live() or visited >= NAME_LIST_LIMIT or time.monotonic() >= deadline:
            incomplete = True
            break
        if not isinstance(item, Original):
            incomplete = True
            continue
        if (kinds is not None and item.kind not in kinds) or not readable(item.path):
            continue
        # Finder may hold undecodable names that the renderer and its browse references cannot use.
        try:
            item.path.encode('utf-8')
        except UnicodeEncodeError:
            incomplete = True
            continue
        checked += 1
        name = item.path.rsplit('/', 1)[-1]
        if query in name.casefold():
            matched += 1
            if len(candidates) < limit:
                candidates.append(item)

    hits = []
    for item in candidates:
        if cancelled():
            break
        # Re-stat this page through the same descriptors, refusing a replacement by a symlink or directory.
        if not _same_listed_name(store, item):
            incomplete = True
            continue
        hits.append({'id': item.path, 'vault_id': vault_id, 'path': item.path,
                     'name': item.path.rsplit('/', 1)[-1], 'kind': item.kind, 'text': None, 'place': {}, 'score': 1})
    return hits, {'vault_id': vault_id, 'searched': True, 'names': {'checked': checked, 'matched': matched, 'incomplete': incomplete}}


def _same_listed_name(store, item):
    """Recheck a listed path by stat only. Neither this check nor the walk opens an original."""
    from .vault_record import _walk, check_rel

    try:
        root, inside = store._source(check_rel(item.path))
        try:
            fd = _walk(root, inside[:-1])
            try:
                found = os.stat(inside[-1], dir_fd=fd, follow_symlinks=False)
            finally:
                os.close(fd)
        finally:
            os.close(root)
    except (OSError, RecordError):
        return False
    return stat.S_ISREG(found.st_mode) and (found.st_size, found.st_mtime) == (item.size, item.mtime)


def _acquire_name_walk(gate, wait_seconds, cancelled):
    until = time.monotonic() + wait_seconds
    while not cancelled():
        remaining = max(0, until - time.monotonic())
        if gate.acquire(timeout=min(.05, remaining)):
            return True
        if not remaining:
            break
    return False


class VaultNotOpen(Exception):
    """Fixed text only: no path or catalogue content."""


@dataclass(frozen=True)
class ReviewAccess:
    indexes: 'VaultIndexes'
    vault_id: str
    root: Path
    generation: int
    scan_lock: object
    counts: ReviewCounts
    disk_allowed: bool

    def watch(self):
        with self.indexes._lock:
            if (self.indexes._open.get(self.vault_id) != self.root
                    or self.indexes._review_generations.get(self.vault_id, 0) != self.generation):
                raise VaultNotOpen("This vault's folders changed. Try again.")

    @contextmanager
    def publication(self, watch):
        # The final check and the short SQLite transaction share the lifecycle
        # lock. No canonical filesystem walk is done under this lock.
        with self.indexes._lock:
            self.watch()
            watch()
            yield watch

    def read(self, store, watch, *, may_prune=lambda: True):
        return self.counts.read(store, watch, access=self, may_prune=may_prune)


@dataclass(frozen=True)
class SearchGuard:
    """What one search may return from one vault, from what main says now (task_runner.find_places)."""
    vault_id: str
    folders: tuple              # the ids of the vault's folders now
    reachable: Callable         # (hit) -> may this result still be returned?
    live: Callable              # () -> does main's word on this vault still stand?
    records_current: bool = True


class VaultIndexes:
    def __init__(self, base=None):
        self._base = base
        self._open = {}
        self._generations = {}      # counts each close: a search that spans one answers from nothing
        self._lock = threading.RLock()
        self._name_walks = WeakValueDictionary()
        self._review_walks = WeakValueDictionary()
        self._review_generations = {}
        self._review_revocations_pending = set()
        self._review_vault = None
        self._review_counts = None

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

    def open(self, vault_id, *, worker=False):
        """Open one index beside any others, creating an empty one if this vault has none yet."""
        root = self._root(vault_id)
        with self._lock:
            if vault_id in self._open:
                if not worker:
                    self._select_review_vault(vault_id)
                return root
            if len(self._open) >= MAX_OPEN:
                raise VaultNotOpen('Too many vaults are open.')
            self._private_folder(root.parent)
            self._private_folder(root)
            with scoped_index(vault_id, root):
                initialise()
                with database() as db:
                    from .index_places import ensure
                    ensure(db)
                if not worker:
                    from .task_ledger import sweep_comparison_pages
                    sweep_comparison_pages()
            self._open[vault_id] = root
            if not worker:
                self._select_review_vault(vault_id)
        return root

    def close(self, vault_id):
        with self._lock:
            self._open.pop(vault_id, None)
            self._fence_review(vault_id)
            if vault_id == self._review_vault:
                self._review_vault = None
            self._generations[vault_id] = self._generations.get(vault_id, 0) + 1

    def _select_review_vault(self, vault_id):
        if vault_id != self._review_vault:
            if self._review_vault is not None:
                self._fence_review(self._review_vault)
            self._fence_review(vault_id)
            self._review_vault = vault_id

    def _fence_review(self, vault_id):
        self._review_generations[vault_id] = self._review_generations.get(vault_id, 0) + 1
        if self._review_vault == vault_id:
            self._review_counts = None

    def drop_review_counts(self, vault_id):
        with self._lock:
            self._fence_review(vault_id)

    def revoke_review_counts(self, vault_id):
        with self._lock:
            self._fence_review(vault_id)
            self._review_revocations_pending.add(vault_id)
            if not self._retry_review_revocation(vault_id, timeout=1):
                try:
                    remember_pending_revoke(self._root(vault_id))
                except CACHE_ERRORS:
                    pass    # the in-engine fence still holds if the directory cannot be written

    def _retry_review_revocation(self, vault_id, *, timeout=0):
        # An access revocation still stops the worker if its disposable cache
        # cannot be invalidated on disk. Keep using canonical records until
        # the next Review scan can commit the marker, even across vault closes.
        root = self._root(vault_id)
        try:
            revoke_cache(root, timeout=timeout)
            clear_pending_revoke(root)
        except CACHE_ERRORS:
            return False
        self._review_revocations_pending.discard(vault_id)
        return True

    def rebuild_with_review_fence(self, vault_id, rebuild):
        with self._lock:
            if not rebuild():
                return False
            self._fence_review(vault_id)
            return True

    def review_counts(self, vault_id):
        with self._lock:
            if vault_id not in self._open:
                raise VaultNotOpen('This vault is not open.')
            if vault_id != self._review_vault:
                return ReviewCounts(retain=False)
            if self._review_counts is None:
                self._review_counts = ReviewCounts()
            return self._review_counts

    def review_access(self, vault_id):
        with self._lock:
            counts = self.review_counts(vault_id)
            gate = self._review_walks.get(vault_id)
            if gate is None:
                gate = self._review_walks[vault_id] = threading.Lock()
            root = self._open[vault_id]
            pending = vault_id in self._review_revocations_pending or revoke_pending(root)
            disk_allowed = not pending or self._retry_review_revocation(vault_id)
            return ReviewAccess(self, vault_id, root,
                                self._review_generations.get(vault_id, 0), gate, counts, disk_allowed)

    def opened(self):
        with self._lock:
            return sorted(self._open)

    @contextmanager
    def using(self, vault_id, *, review=None):
        with self._lock:
            if review is not None:
                review.watch()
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

    def replace_record_items(self, vault_id, store, wait_ms=None):
        """`refresh_record_items` for a store already open. The records are read before the index is locked, so a
        record saved meanwhile (a person's decision, already put into the index) would be older here than there.
        So once the index is locked every record file is looked at again, and any that changed since is read again:
        what is written is never older than a record whose change was finished before this wrote. A record or folder
        that could not be read keeps its rows and what was seen of it, so the next search reads it again. `wait_ms`
        bounds the wait for another writer; on timeout sqlite3.OperationalError is raised and nothing changes."""
        from .exact_text import refresh_exact_text
        before, _unseen = store.record_stats()
        rows, problems = store.rebuild_all()
        with self.using(vault_id), database() as db:
            if wait_ms is not None:
                db.execute(f'PRAGMA busy_timeout={int(wait_ms)}')
            db.execute(RECORD_TABLE)
            db.execute(RECORD_SEEN_TABLE)
            db.execute('BEGIN IMMEDIATE')
            now, unseen = store.record_stats()
            again = {record for record in before.keys() | now.keys() if before.get(record) != now.get(record)} | {problem.record for problem in problems}
            fresh, failed = {}, set(unseen) | {problem.record for problem in problems if problem.record not in now}   # a folder rebuild could not list
            for record in sorted(again & now.keys()):
                try:
                    fresh[record] = _read_row(store, record)
                except (OSError, RecordError):
                    failed.add(record)
            rows = [row for row in rows if row.record not in again and not _under(row.record, failed)] + [row for row in fresh.values() if row is not None]
            kept_rows = [tuple(row) for row in db.execute('SELECT * FROM record_items') if _under(row['record'], failed)]
            kept_seen = [tuple(row) for row in db.execute('SELECT * FROM record_seen') if _under(row['record'], failed)]
            db.execute('DELETE FROM record_items')
            db.executemany('INSERT OR REPLACE INTO record_items VALUES(?,?,?,?,?,?,?,?,?)', [_record_row(r) for r in rows])
            db.executemany('INSERT OR IGNORE INTO record_items VALUES(?,?,?,?,?,?,?,?,?)', kept_rows)
            db.execute('DELETE FROM record_seen')
            db.executemany('INSERT INTO record_seen VALUES(?,?,?,?)', [(record, *seen) for record, seen in now.items() if not _under(record, failed)])
            db.executemany('INSERT OR IGNORE INTO record_seen VALUES(?,?,?,?)', kept_seen)
            refresh_exact_text(db)
            if not failed:
                db.execute('INSERT OR REPLACE INTO metadata VALUES(?,?)', (RECORD_READING_PROJECTION, '1'))
        return {'items': len(rows), 'problems': len(failed)}

    def refresh_record_item(self, vault_id, store, path):
        """One item's row of `record_items` and its exact words, from its record as it is now: after a person's
        decision, so what they accepted is found at once. See `refresh_records`."""
        try:
            return self.refresh_records(vault_id, store, [store.record_file(path)])
        except (OSError, RecordError):
            return False

    def refresh_records(self, vault_id, store, records):
        """These record files' rows of `record_items` and their exact words, and nothing else in the index. Each
        file is looked at, then read, inside the index's lock, and what was seen before reading is stored: a record
        saved after that differs from it, so the next search reads it again (`sync_records`). A record that could not
        be read keeps its rows and is not marked seen, so the next search tries it again. False if anything was left
        for then: a vault that is not open, an index another process is writing, or a record that could not be read."""
        import sqlite3
        from . import exact_text
        try:
            with self.using(vault_id), database() as db:
                db.execute(f'PRAGMA busy_timeout={REFRESH_WAIT_MS}')
                db.execute(RECORD_TABLE)
                db.execute(RECORD_SEEN_TABLE)
                db.execute('BEGIN IMMEDIATE')
                words = exact_text.available(db)
                current = words and exact_text.is_current(db)
                changed, complete = {}, True
                for record in records:
                    try:
                        seen = store.record_stat(record)
                        row = _read_row(store, record) if seen else None
                    except (OSError, RecordError):
                        complete = False
                        continue
                    for found in db.execute('SELECT path FROM record_items WHERE record=?', (record,)):
                        changed.setdefault(found['path'], None)
                    db.execute('DELETE FROM record_items WHERE record=?', (record,))
                    if row is not None:
                        db.execute('INSERT OR REPLACE INTO record_items VALUES(?,?,?,?,?,?,?,?,?)', _record_row(row))
                        changed[row.path] = row
                    if seen:
                        db.execute('INSERT OR REPLACE INTO record_seen VALUES(?,?,?,?)', (record, *seen))
                    else:
                        db.execute('DELETE FROM record_seen WHERE record=?', (record,))
                if words:
                    exact_text.replace_records(db, changed)
                    if current:
                        exact_text.mark_current(db)
            return complete
        except (VaultNotOpen, sqlite3.OperationalError):
            return False

    def sync_records(self, vault_id, store):
        """Before exact words are searched: every record file that differs from what the index last read of it is read
        again, whoever changed it and whatever stopped the index hearing of it then. Nothing is read when nothing
        differs. Many changes at once, or an index that has never been through this (no `record_seen` yet), are one
        whole rewrite; after it `record_seen` holds every record, so that happens once and not on every search. Writes
        wait at most REFRESH_WAIT_MS for another writer. False if anything was left: this search answers from what
        is there, marked stale, and the mismatch with the record files is still there to retry."""
        import sqlite3
        try:
            now, unseen = store.record_stats()
            with self.using(vault_id), database() as db:
                held = bool(db.execute("SELECT 1 FROM sqlite_master WHERE name='record_seen'").fetchone())
                projected = bool(db.execute('SELECT 1 FROM metadata WHERE key=?', (RECORD_READING_PROJECTION,)).fetchone())
                seen = {row[0]: tuple(row[1:]) for row in db.execute('SELECT record,size,mtime_ns,inode FROM record_seen')} if held else {}
            changed = sorted(record for record in now.keys() | seen.keys() if now.get(record) != seen.get(record) and not _under(record, unseen))
            if not changed and held and projected:
                return not unseen
            if not held or not projected or len(changed) > SYNC_LIMIT:
                result = self.replace_record_items(vault_id, store, wait_ms=REFRESH_WAIT_MS)
                return result['problems'] == 0
            return self.refresh_records(vault_id, store, changed) and not unseen
        except (VaultNotOpen, OSError, RecordError, sqlite3.OperationalError):
            return False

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

    def find(self, guards, query=None, picture=None, *, kinds=None, limit=8):
        """One query, in words or a picture, across vaults, as ranked places. Each `SearchGuard` names a vault and
        what may be returned from it, as main sees it now. Every hit names its vault, its kind and its place. A
        vault that cannot be searched is reported and the others still answer; a vault that was not open
        when the query began refuses it, as `search` does.

        The query is embedded once and on this Mac. Vectors in one space compare directly, but the words of
        a query lie closer to words than to pictures, so a picture would never reach the top on similarity alone.
        So words and pictures are each ranked across all the vaults, and fused by reciprocal rank (index_places.fuse).
        `score` is that; `similarity` is the cosine.

        Only the page about to be returned is checked against its source, so a large vault stays fast, walking down
        the ranking from candidates enough for a page. If a vault's access changed at any point, by a close, a
        reopening or a fence, nothing of it comes back.
        """
        from . import index_places as places
        from .embedding_space import places_status, require_compatible, space_for
        guards = list({guard.vault_id: guard for guard in guards}.values())
        with self._lock:
            if any(guard.vault_id not in self._open for guard in guards):
                raise VaultNotOpen('This vault is not open.')
            generations = {guard.vault_id: self._generations.get(guard.vault_id, 0) for guard in guards}
        space, vector = space_for(), None
        found, vaults = {view: [] for view in places.VIEWS}, {}
        wide = limit * CANDIDATES_PER_RESULT

        def gone(vault_id):
            vaults[vault_id] = {'vault_id': vault_id, 'searched': False, 'message': 'Access to this vault changed, so it was not searched.'}

        def live(guard):
            with self._lock:
                return self._generations.get(guard.vault_id, 0) == generations[guard.vault_id] and guard.vault_id in self._open and guard.live()
        for order, guard in enumerate(guards):
            vault_id, folders = guard.vault_id, sorted(guard.folders)
            if not live(guard):
                gone(vault_id)
                continue
            try:
                with self.using(vault_id), database() as db:
                    current = places_status(db)['compatible']
                    try:
                        require_compatible(db)
                        catalogue = True
                    except DesktopError:
                        catalogue = False
                    if vector is None and (current or catalogue) and places.holds_anything(db, space.id):
                        vector = space.query_vector(query, picture)
                    vaults[vault_id] = {'vault_id': vault_id, 'searched': current or catalogue, 'rebuild': not current, 'kinds': places.counts(db, space.id, folders) if current else {}}
                    if not current:
                        vaults[vault_id]['message'] = "This vault's search index was made by a different model. Rebuild it to search it again."
                    if vector is None:
                        continue
                    for view in places.VIEWS:
                        hits = places.nearest_places(db, space.id, vector, view, kinds, wide, folders) if current else []
                        hits += places.nearest_passages(db, vector, view, kinds, wide) if catalogue else []
                        found[view] += [(order, hit | {'vault_id': vault_id}) for hit in hits]
            except VaultNotOpen:
                gone(vault_id)
        return self._page(guards, places.fuse(found, 'text' if picture is None else 'picture'), limit, vaults, gone, live)

    def _page(self, guards, ranked, limit, vaults, gone, live, *, dedupe_transcripts=False):
        """The hits returned, walking down `ranked` until a page is reachable, then a last look at every vault."""
        by_vault = {guard.vault_id: guard for guard in guards}
        kept, timed = [], set()
        for hit in ranked:
            if len(kept) >= limit:
                break
            try:
                with self.using(hit['vault_id']):
                    if by_vault[hit['vault_id']].reachable(hit):
                        if dedupe_transcripts:
                            # A place can replace its record's transcript only once it passes reachability.
                            source = hit['match']['source']
                            key = (hit['vault_id'], hit['path'])
                            if source == 'record:transcript' and key in timed:
                                continue
                            if source == 'place' and key not in timed:
                                timed.add(key)
                                kept = [row for row in kept if not (row['match']['source'] == 'record:transcript'
                                        and (row['vault_id'], row['path']) == key)]
                        kept.append(hit)
                    else:
                        vaults[hit['vault_id']]['dropped'] = vaults[hit['vault_id']].get('dropped', 0) + 1
            except VaultNotOpen:
                gone(hit['vault_id'])
        # The last look. Anything after this is main's: it looks again before the window sees a result.
        for guard in guards:
            if not live(guard):
                gone(guard.vault_id)
                kept = [hit for hit in kept if hit['vault_id'] != guard.vault_id]
        return {'hits': [{key: value for key, value in hit.items() if not key.startswith('_')} for hit in kept], 'vaults': list(vaults.values())}

    def find_names(self, places, query, kinds=None, limit=8, *, cancelled=lambda: False):
        """List originals under main's checked grants. No model, records or index queries."""
        from .task_runner import _checked_store, _fences

        places = list({place.vault_id: place for place in places}.values())
        with self._lock:
            generations = {place.vault_id: self._generations.get(place.vault_id, 0) for place in places if place.vault_id in self._open}

        def live(place):
            with self._lock:
                return (place.vault_id in self._open
                        and generations.get(place.vault_id) == self._generations.get(place.vault_id, 0)
                        and place.epoch >= _fences.get(place.vault_id, 0))

        def unavailable(place, message):
            return {'vault_id': place.vault_id, 'searched': False, 'message': message}

        deadline = time.monotonic() + NAME_SEARCH_SECONDS
        wait_left = NAME_SEARCH_SECONDS
        results = {}
        for place in places:
            if cancelled():
                break
            if not live(place):
                continue
            if time.monotonic() >= deadline:
                results[place.vault_id] = [], unavailable(place, 'File name listing stopped before reaching this vault.')
                continue
            # Keep the gate with the filesystem work until it really ends. A stuck walk may still own
            # this vault after a disconnect, but later requests can move on to other vaults.
            with self._lock:
                gate = self._name_walks.setdefault(place.vault_id, threading.Lock())
            waiting_since = time.monotonic()
            acquired = _acquire_name_walk(gate, wait_left, cancelled)
            waited = time.monotonic() - waiting_since
            wait_left = max(0, wait_left - waited)
            deadline += waited      # time queued does not take away the remaining listing budget
            if not acquired:
                results[place.vault_id] = [], unavailable(place, 'An earlier listing of this vault is still running.')
                continue
            try:
                if cancelled():
                    break
                if not live(place):
                    continue
                store = _checked_store(place)
                try:
                    results[place.vault_id] = _find_names_in(store, place.vault_id, query.casefold(), kinds, limit, deadline,
                                                           lambda: live(place), cancelled)
                finally:
                    store.close()
            except (DesktopError, RecordError, OSError):
                results[place.vault_id] = [], unavailable(place, "This vault's folders or record folder are not connected.")
            finally:
                gate.release()

        if cancelled():
            return {'hits': [], 'vaults': [], 'method': 'names'}

        pages, vaults = [], []
        for place in places:
            if not live(place):
                vaults.append(unavailable(place, 'Access to this vault changed, so it was not searched.'))
                continue
            found, line = results[place.vault_id]
            pages.append(found)
            vaults.append(line)
        interleaved = (hit for row in zip_longest(*pages) for hit in row if hit is not None)
        hits = list(islice(interleaved, limit))
        return {'hits': hits, 'vaults': vaults, 'method': 'names'}

    def find_words(self, guards, query, kinds=None, limit=8):
        """Exact words across vaults, with `find`'s guards: the same generations, folders, reachability and last look.
        Nothing is embedded and no model is loaded. Each vault says what it looked in (`words`), so a short answer is
        never taken for absence. A vault whose SQLite has no full-text search says so and is not searched.

        The table is brought up to date first if what it was made from has changed (exact_text.refresh_exact_text).
        If another process is writing the index just then, the search answers from the table as it was: what it
        returns is still checked against its source, and the record, before it goes back."""
        import sqlite3
        from . import exact_text
        guards = list({guard.vault_id: guard for guard in guards}.values())
        with self._lock:
            if any(guard.vault_id not in self._open for guard in guards):
                raise VaultNotOpen('This vault is not open.')
            generations = {guard.vault_id: self._generations.get(guard.vault_id, 0) for guard in guards}
        terms = exact_text.terms_of(query)
        if len(terms) > exact_text.MAX_TERMS:      # refused, never shortened: a dropped word would widen the search
            return {'hits': [], 'vaults': [{'vault_id': guard.vault_id, 'searched': False, 'message': exact_text.TOO_MANY} for guard in guards],
                    'method': 'words', 'terms': [], 'refused': exact_text.TOO_MANY}
        found, vaults = [], {}
        wide = limit * CANDIDATES_PER_RESULT

        def gone(vault_id):
            vaults[vault_id] = {'vault_id': vault_id, 'searched': False, 'message': 'Access to this vault changed, so it was not searched.'}

        def live(guard):
            with self._lock:
                return self._generations.get(guard.vault_id, 0) == generations[guard.vault_id] and guard.vault_id in self._open and guard.live()
        for order, guard in enumerate(guards):
            vault_id, folders = guard.vault_id, sorted(guard.folders)
            if not live(guard):
                gone(vault_id)
                continue
            try:
                with self.using(vault_id), database() as db:
                    db.execute(f'PRAGMA busy_timeout={REFRESH_WAIT_MS}')
                    try:
                        held = exact_text.available(db)
                    except sqlite3.OperationalError:     # the table is not there yet, and another writer holds the index
                        vaults[vault_id] = {'vault_id': vault_id, 'searched': False, 'stale': True, 'message': exact_text.BUSY}
                        continue
                    if not held:
                        vaults[vault_id] = {'vault_id': vault_id, 'searched': False, 'unavailable': True, 'message': exact_text.UNAVAILABLE}
                        continue
                    line = vaults[vault_id] = {'vault_id': vault_id, 'searched': bool(terms)}
                    try:
                        exact_text.refresh_exact_text(db, force=False)
                    except sqlite3.OperationalError:
                        line['stale'] = True
                    if not guard.records_current:
                        line['stale'] = True
                    db.execute('PRAGMA busy_timeout=30000')
                    line['words'] = exact_text.coverage(db, kinds, folders)
                    if not terms:
                        line['message'] = exact_text.NO_WORDS
                        continue
                    found += [(order, hit | {'vault_id': vault_id}) for hit in exact_text.search(db, terms, kinds, wide, folders)]
            except VaultNotOpen:
                gone(vault_id)
        found.sort(key=lambda pair: (-pair[1]['score'], pair[0], pair[1]['id']))
        answer = self._page(guards, [hit for _, hit in found], limit, vaults, gone, live, dedupe_transcripts=True)
        return answer | {'method': 'words', 'terms': terms}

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
