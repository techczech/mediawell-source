"""In-memory summaries for a vault's Review and worklist. The record files are authoritative."""
from collections import Counter
from sys import getsizeof
from threading import Lock
from typing import NamedTuple

from .recognition import READ_TEXT, is_reading_field
from .vault_record import RecordChangedWhileReading


CACHE_RECORDS = 100_000
CACHE_BYTES = 96 * 1024 * 1024


class ReviewFacts(NamedTuple):
    kind: str
    waiting: int
    pending: tuple
    accepted: tuple
    fields: tuple


def _facts(record):
    entries = record.meta.get('machine', {}).get('entries', {})
    pending = record.pending_proposals()
    by_task = lambda entries: tuple(Counter(task for task in map(record._task_of, entries) if task).items())
    return ReviewFacts(record.meta['kind'], len(pending), by_task(pending),
                       by_task(entry['active'] for entry in entries.values()),
                       tuple({READ_TEXT if is_reading_field(name) else name for name in entries}))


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
        """Read current stamps once. A changed record is counted from the stable file we opened.

        The view is per record: concurrent updates to other files do not invalidate every count.
        An unstable file is tried once more. Missing records were absent when opened; malformed
        or unreadable records prevent an exact Review total but retain coverage's partial totals.
        """
        while not self._lock.acquire(timeout=0.05):
            watch()
        try:
            watch()
            stamps, unseen = store.record_stats(change_time=True, watch=watch)
            entries = self._entries
            for path in entries.keys() - stamps.keys():
                self.bytes -= entries.pop(path)[2]
            facts, problems = [], len(unseen)
            for path, stamp in stamps.items():
                watch()
                stored = entries.get(path)
                if stored is not None and stored[0] != stamp:
                    self.bytes -= entries.pop(path)[2]
                    stored = None
                if stored is None:
                    try:
                        try:
                            reading = store.read_review_record(path)
                        except RecordChangedWhileReading:
                            reading = store.read_review_record(path)
                        if reading is None:
                            continue
                        stamp, record = reading
                        facts_for_record = _facts(record)
                        cost = _size((path, stamp, facts_for_record)) + 144 if self._retain else 0
                        stored = stamp, facts_for_record, cost
                    except Exception:  # Same per-file refusal as the canonical record walk.
                        problems += 1
                        continue
                    if self._retain and len(entries) < CACHE_RECORDS and self.bytes + stored[2] <= CACHE_BYTES:
                        entries[path] = stored
                        self.bytes += stored[2]
                facts.append(stored[1])
            watch()
            return facts, problems
        finally:
            self._lock.release()
