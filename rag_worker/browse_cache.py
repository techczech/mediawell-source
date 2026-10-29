"""Preview cache for unsaved browsing: in this engine's memory only, bounded in bytes and entries.

The cache never touches the filesystem: it opens, creates, renames, links, deletes and scans
nothing. Previews written to disk by earlier MediaWell builds (a `browse-cache` folder in
the project data, with its receipt journals and entries) are therefore left exactly as they
are: not read, not served, not cleaned up. Nothing removes them in the background.

Why memory and not disk: deleting files safely in a folder that another process of the same
user can change needs authority this engine does not have (macOS has no unlink by
descriptor, and a journal in that folder cannot prove who wrote it). The browse-first plan
permits bounded in-memory display instead of a disk cache, so unsaved browsing keeps its
previews here and loses them when the engine stops. Remembered workspaces (a later ticket)
keep their own planned persistence contract and writer; this module does not implement it.

Bounds: at most `budget` bytes of preview data and `max_entries` entries; the least recently
used entries are dropped first. Each stored value is this cache's own immutable copy, so it
never keeps a larger caller buffer alive. Accounting counts preview bytes only; the
per-entry bookkeeping (key string, dictionary slot) adds a few hundred bytes per entry. The
budget bounds this cache, not the engine: decoding, discovery inventories and the renderer
use memory of their own.
"""
from collections import OrderedDict
import re
import threading

# 128 MiB: a gallery renders at most 200 cards, each preview at most 512 KiB (100 MiB at
# worst), and typical 1,024-pixel previews are far smaller. Within the plan's 512 MiB limit.
CACHE_BUDGET_BYTES = 128 * 1024 * 1024
MAX_ENTRIES = 2048
ENTRY_MAX_BYTES = 512 * 1024
KEY = re.compile(r'^[0-9a-f]{64}$')


class PreviewCache:
    """Least-recently-used preview bytes within a byte and entry budget, for one engine's lifetime."""

    def __init__(self, budget=CACHE_BUDGET_BYTES, entry_max=ENTRY_MAX_BYTES, max_entries=MAX_ENTRIES):
        for value in (budget, entry_max, max_entries):
            if isinstance(value, bool) or not isinstance(value, int) or value < 1:
                raise ValueError('cache bounds must be positive integers')
        self.budget, self.entry_max, self.max_entries = budget, entry_max, max_entries
        self._lock = threading.Lock()
        self._entries = OrderedDict()  # key -> bytes, least recently used first
        self._used = 0
        self._closed = False

    def get(self, key):
        """The stored preview for `key` (marked most recently used), or None."""
        with self._lock:
            if self._closed:
                return None
            data = self._entries.get(key)
            if data is not None:
                self._entries.move_to_end(key)
            return data

    def put(self, key, data):
        """Keeps a copy of `data` under `key`, dropping least recently used entries to fit.

        A value larger than one entry or the whole budget is not kept, and nothing is dropped
        for it. Replacing a key first releases the bytes of the value it replaces.
        """
        if not isinstance(key, str) or not KEY.match(key) or not isinstance(data, (bytes, bytearray, memoryview)):
            return False
        value = bytes(data)  # this cache's own copy: never a view that keeps a larger buffer alive
        size = len(value)
        if size == 0 or size > min(self.entry_max, self.budget):
            return False
        with self._lock:
            if self._closed:
                return False
            replaced = self._entries.pop(key, None)
            if replaced is not None:
                self._used -= len(replaced)
            while self._entries and (self._used + size > self.budget or len(self._entries) >= self.max_entries):
                _, dropped = self._entries.popitem(last=False)
                self._used -= len(dropped)
            self._entries[key] = value
            self._used += size
            return True

    def stats(self):
        """Current entries and accounted bytes, read under the same lock as get/put/close."""
        with self._lock:
            return {'entries': len(self._entries), 'bytes': self._used, 'budget': self.budget,
                    'maxEntries': self.max_entries, 'closed': self._closed}

    def close(self):
        """Drops every preview; later gets miss and puts keep nothing."""
        with self._lock:
            self._closed = True
            self._entries.clear()
            self._used = 0
