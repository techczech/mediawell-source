"""What a task works on, read from the vault's folders and its record, and never from a model.

Scope resolution, the five sample items, coverage, what is new to the folders, and time ranges.
Nothing here opens an original or writes anything.
"""
import hashlib
import json
import math
import os
import time

from .browse_documents import has_sql_name
from .recognition import READ_TEXT, is_reading_field
from .vault_record import Original, RecordError, kind_for

SAMPLE_SIZE = 5
SETTLE_SECONDS = 60     # a file still being copied in is not new yet
MIN_MEASURES = 2


def readable(path):
    """Whether a path may be given to a model at all. Decided from the name alone: `.sql` anywhere
    in it, as a file or a folder, is never read."""
    parts = path.split('/')
    return kind_for(parts[-1]) is not None and not any(has_sql_name(part) for part in parts)


def listed(store, watch=None):
    """The items in the folders. `watch` is called for each and may raise: a walk outside the control lock
    must end when the vault's folders change, as a job does."""
    found = []
    for entry in store.originals():
        if watch is not None:
            watch()
        if isinstance(entry, Original) and readable(entry.path):
            found.append(entry)
    return found


def _unlisted(path):
    """A named item that was not found: planned anyway, so that it is listed with its reason."""
    return Original(path, kind_for(path.rsplit('/', 1)[-1]) or 'unknown', 0, 0)


def resolve(store, scope, *, items=None, tagged=None):
    """The items a scope covers, in path order. Items a person named one by one are always included:
    one that is missing or never readable fails on its own, with its reason, and says so.
    A caller resolving several scopes can supply their shared inventory and this tag's paths."""
    kind = scope['type']
    if items is None:
        items = listed(store)
    if kind in ('item', 'selection'):
        named = [scope['path']] if kind == 'item' else scope['paths']
        found = {entry.path: entry for entry in items}
        return sorted((found.get(path, _unlisted(path)) for path in named), key=lambda entry: entry.path)
    if kind == 'folder':
        prefix = scope['path'] + '/'
        return [entry for entry in items if entry.path.startswith(prefix)]
    if kind == 'kind':
        return [entry for entry in items if entry.kind in scope['kinds']]
    if kind == 'tag':
        if tagged is None:
            tagged = {row.path for row in store.rebuild_all()[0] if scope['tag'] in row.tags or scope['tag'] in row.machine_tags}
        return [entry for entry in items if entry.path in tagged]
    return items


def scope_digest(scope):
    return hashlib.sha256(json.dumps(scope, sort_keys=True).encode()).hexdigest()


def _features(entry):
    parts = entry.path.split('/')
    return (entry.kind, parts[0], '/'.join(parts[:-1]), os.path.splitext(parts[-1])[1].lower(),
            math.log1p(entry.size), entry.mtime)


def _distance(one, other, spread):
    score = 8 * (one[0] != other[0]) + 4 * (one[1] != other[1]) + 2 * (one[2] != other[2]) + 1 * (one[3] != other[3])
    return score + sum(abs(one[i] - other[i]) / spread[i] for i in (4, 5) if spread[i])


def _order(entry):
    return hashlib.sha256(entry.path.encode()).hexdigest()


def pick_sample(items, count=SAMPLE_SIZE):
    """Up to `count` items chosen to differ, not at random: each next one is the item furthest from
    those already chosen, by kind, then folder, then file type, then size and date. The same items
    always give the same choice, so tries can be compared."""
    pool = sorted(items, key=_order)
    if len(pool) <= count:
        return sorted(pool, key=lambda entry: entry.path)
    features = {entry.path: _features(entry) for entry in pool}
    spread = {i: max(row[i] for row in features.values()) - min(row[i] for row in features.values()) for i in (4, 5)}
    kinds = {}
    for entry in pool:
        kinds[entry.kind] = kinds.get(entry.kind, 0) + 1
    common = max(sorted(kinds), key=kinds.get)
    same = sorted((entry for entry in pool if entry.kind == common), key=lambda entry: (entry.size, _order(entry)))
    chosen = [same[len(same) // 2]]
    while len(chosen) < count:
        best = max((entry for entry in pool if entry not in chosen),
                   key=lambda entry: min(_distance(features[entry.path], features[other.path], spread) for other in chosen))
        chosen.append(best)
    return sorted(chosen, key=lambda entry: entry.path)


def coverage(store):
    """Per kind: how many items the folders hold, how many have a record, how many records hold
    each field, how many proposals are waiting, in all and by the task that asked, and how many accepted
    entries each task made (`acceptedBy`). Counted from the record itself, never the index."""
    kinds = {}

    def line(kind):
        return kinds.setdefault(kind, {'items': 0, 'recorded': 0, 'fields': {}, 'waiting': 0, 'waitingBy': {}, 'acceptedBy': {}})
    for entry in listed(store):
        line(entry.kind)['items'] += 1
    rows, problems = store.rebuild_all()
    for row in rows:
        counts = line(row.kind)
        counts['recorded'] += 1
        counts['waiting'] += row.pending_proposals
        for task, number in row.pending_tasks:
            counts['waitingBy'][task] = counts['waitingBy'].get(task, 0) + number
        for task, number in row.accepted_by:
            counts['acceptedBy'][task] = counts['acceptedBy'].get(task, 0) + number
        for field in {READ_TEXT if is_reading_field(name) else name for name in row.machine}:
            counts['fields'][field] = counts['fields'].get(field, 0) + 1
    return {'kinds': kinds, 'unreadable_records': len(problems)}


def new_items(store, seen, within, *, now=None):
    """Settled items of the scope (`within`, a set of paths) not seen before. A file that has a
    record elsewhere has moved or been copied in again, so it is not new: the second list says
    which of them to count as seen. One that cannot be read now is left for the next look."""
    now = time.time() if now is None else now
    fresh = [entry for entry in listed(store)
             if entry.path in within and entry.path not in seen and now - entry.mtime >= SETTLE_SECONDS]
    if not fresh:
        return [], []
    known = {row.fingerprint for row in store.rebuild_all()[0]}
    new, moved = [], []
    for entry in fresh:
        try:
            (moved if store.identify(entry.path).fingerprint in known else new).append(entry)
        except (OSError, RecordError):
            continue
    return new, moved


def time_range(counts, measures):
    """A low and a high from what was measured on this Mac, or none. Every kind in `counts` needs
    at least two measurements that differ: one figure, or one kind guessed from another, would be
    a single number dressed as a range."""
    items = sum(counts.values())
    unmeasured = sorted(kind for kind in counts
                        if len(measures.get(kind, ())) < MIN_MEASURES or max(measures[kind]) <= min(measures[kind]))
    if not items or unmeasured:
        return {'measured': False, 'items': items, 'unmeasured': unmeasured}
    low = sum(count * min(measures[kind]) for kind, count in counts.items())
    high = sum(count * max(measures[kind]) for kind, count in counts.items())
    return {'measured': True, 'items': items, 'unmeasured': [], 'low_seconds': math.floor(low), 'high_seconds': math.ceil(high)}


