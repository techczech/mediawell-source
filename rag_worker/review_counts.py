"""Bounded in-memory summaries of a vault's canonical records for Review and coverage."""
from contextlib import ExitStack
import os
import stat
from sys import getsizeof
from threading import Lock
from time import time_ns

from . import review_cache, vault_record
from .review_cache import DiskReviewFacts, reliable_change_time
from .vault_record import RecordChangedWhileReading, RebuildProblem


CACHE_RECORDS = 100_000
CACHE_BYTES = 96 * 1024 * 1024
# A change within the same coarse filesystem tick can leave the entire stamp equal.
CHANGE_TIME_WINDOW_NS = 2_000_000_000


def _size(value):
    # An upper estimate: charge shared strings and numbers again each place they occur.
    return getsizeof(value) + (sum(map(_size, value)) if isinstance(value, tuple) else 0)


def _review_roots(roots):
    identities, reliable = {}, {}
    for scope, fd in roots.items():
        st = os.fstat(fd)
        identities[scope] = f'{st.st_dev}:{st.st_ino}'
        if reliable_change_time(fd):
            reliable[scope] = st.st_dev
    return identities, reliable


class ReviewCounts:
    def __init__(self, *, retain=True):
        self._retain = retain
        self._lock = Lock()
        self._entries = {}
        self._disk_basis = None
        self.bytes = 0

    def read(self, store, watch, *, access=None, may_prune=lambda: True):
        """Check file stamps in one canonical walk. One bad record withholds the exact total."""
        gate = access.scan_lock if access else self._lock
        while not gate.acquire(timeout=0.05):
            watch()
        with ExitStack() as stack:
            stack.callback(gate.release)
            watch()
            verified_before = time_ns() - CHANGE_TIME_WINDOW_NS
            roots, reliable = _review_roots(store.review_roots())
            disk = None
            if access and access.disk_allowed and reliable:
                with access.publication(watch):
                    disk = DiskReviewFacts.open(access.root)
                if disk is not None:
                    stack.callback(disk.close)
            basis = (review_cache.CACHE_VERSION, vault_record.REVIEW_FACTS_VERSION,
                     disk.generation if disk else None)
            if basis != self._disk_basis:
                self._entries.clear()
                self.bytes = 0
                self._disk_basis = basis
            return self._scan(store, watch, access, disk, roots, reliable, verified_before, may_prune)

    def _scan(self, store, watch, access, disk, roots, reliable, verified_before, may_prune):
        entries = self._entries
        unseen = set(entries)
        seen = {scope: (roots[scope], set()) for scope in reliable} if disk else {}
        pending = []

        def publication():
            return access.publication(watch)

        def flush():
            if pending:
                disk.upsert(pending, publication)
                pending.clear()

        def read_record(parent, parts, path):
            watch()
            scope = parts[0] if parts[0] in roots else ''
            root = roots[scope]
            key = (scope, root, path)
            unseen.discard(key)
            if scope in seen:
                seen[scope][1].add(path)
            name = parts[-1]
            stored = entries.get(key)
            if stored is not None or scope in seen:
                try:
                    current = os.stat(name, dir_fd=parent, follow_symlinks=False)
                except OSError:
                    current = None
                if current is not None and stat.S_ISREG(current.st_mode):
                    stamp = vault_record._review_stamp(current)
                    if stamp[1] < verified_before:
                        if stored is not None and stamp == stored[0]:
                            return stored[1]
                        if scope in seen and stamp[3] == reliable[scope]:
                            facts = disk.lookup(scope, path, root, stamp)
                            if facts is not None:
                                self._remember(key, stamp, facts)
                                return facts
                if stored is not None:
                    self.bytes -= entries.pop(key)[2]
            try:
                try:
                    reading = vault_record._read_file(parent, name, stamped=True)
                except RecordChangedWhileReading:
                    reading = vault_record._read_file(parent, name, stamped=True)
                if reading is None:
                    return RebuildProblem(path, 'record disappeared during the count')
                stamp, raw = reading
                facts = store._parse_item(parts, raw).review_facts()
            except Exception as exc:  # Same per-file refusal as the canonical record walk.
                return RebuildProblem(path, f'cannot read: {exc}')
            if stamp[1] < verified_before:
                self._remember(key, stamp, facts)
                if scope in seen and stamp[3] == reliable[scope]:
                    pending.append((scope, path, root, stamp, facts))
                    if len(pending) >= review_cache.BATCH_ROWS:
                        flush()
            return facts

        facts, problems = [], 0
        for item in store.scan_review(read_record):
            if isinstance(item, RebuildProblem):
                watch()
                problems += 1
            else:
                facts.append(item)
        watch()
        flush()
        if not problems:
            if disk is not None and may_prune():
                disk.prune(seen, roots.keys() - {''}, publication, may_prune)
            for key in unseen:
                self.bytes -= entries.pop(key)[2]
        watch()
        return facts, problems

    def _remember(self, key, stamp, facts):
        if key in self._entries:
            self.bytes -= self._entries.pop(key)[2]
        if self._retain and len(self._entries) < CACHE_RECORDS:
            cost = _size((key, stamp, facts)) + 144
            if self.bytes + cost <= CACHE_BYTES:
                self._entries[key] = stamp, facts, cost
                self.bytes += cost
