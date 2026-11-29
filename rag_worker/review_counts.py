"""In-memory summaries for a vault's Review and worklist. The record files are authoritative."""
import os
import stat
from sys import getsizeof
from threading import Lock
from time import time_ns

from . import vault_record
from .vault_record import RecordChangedWhileReading, RebuildProblem


CACHE_RECORDS = 100_000
CACHE_BYTES = 96 * 1024 * 1024
# A change within the same coarse filesystem tick can leave the entire stamp equal.
CHANGE_TIME_WINDOW_NS = 2_000_000_000


def _size(value):
    # An upper estimate: charge shared strings and numbers again each place they occur.
    return getsizeof(value) + (sum(map(_size, value)) if isinstance(value, tuple) else 0)


class ReviewCounts:
    def __init__(self, *, retain=True):
        self._retain = retain
        self._lock = Lock()
        self._entries = {}
        self.bytes = 0

    def read(self, store, watch):
        """Read or reuse facts in one canonical walk, without reopening each record's parent.

        Reuse requires an old, unchanged stamp. A file opened for reading supplies its own stamp.
        An unstable file is tried once more. A file that cannot be read prevents an exact Review
        total but retains coverage's partial totals.
        """
        while not self._lock.acquire(timeout=0.05):
            watch()
        try:
            watch()
            verified_before = time_ns() - CHANGE_TIME_WINDOW_NS
            entries = self._entries
            unseen = set(entries)

            def read_record(parent, parts, path):
                watch()
                unseen.discard(path)
                name = parts[-1]
                stored = entries.get(path)
                if stored is not None:
                    try:
                        current = os.stat(name, dir_fd=parent, follow_symlinks=False)
                    except OSError:
                        current = None
                    if (current is not None and stat.S_ISREG(current.st_mode)
                            and vault_record._review_stamp(current) == stored[0] and stored[0][1] < verified_before):
                        return stored[1]
                    self.bytes -= entries.pop(path)[2]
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
                if self._retain and stamp[1] < verified_before and len(entries) < CACHE_RECORDS:
                    cost = _size((path, stamp, facts)) + 144
                    if self.bytes + cost <= CACHE_BYTES:
                        entries[path] = stamp, facts, cost
                        self.bytes += cost
                return facts

            facts, problems = [], 0
            for item in store.scan_review(read_record):
                if isinstance(item, RebuildProblem):
                    watch()
                    problems += 1
                else:
                    facts.append(item)
            for path in unseen:
                self.bytes -= entries.pop(path)[2]
            watch()
            return facts, problems
        finally:
            self._lock.release()
