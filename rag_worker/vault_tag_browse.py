"""Read and page the person-made tag membership of a vault's canonical records."""
from collections import Counter
from dataclasses import dataclass
from typing import Iterable

from .vault_record import KIND_EXTENSIONS, RebuildProblem, RecordError, RecordStore


PAGE_SIZE = 40


class TagBrowseUnavailable(Exception):
    """The canonical record store could not be read."""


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


def read_tag_membership(store: RecordStore, members: Iterable[str]) -> TagMembership:
    """Scan an open record store for the folder IDs supplied by trusted vault authority."""
    member_ids = frozenset(members)
    items = []
    unreadable = 0
    try:
        for row in store.rebuild():
            if isinstance(row, RebuildProblem):
                if row.record == '.' or row.record.split('/', 1)[0] in member_ids:
                    unreadable += 1
                continue
            folder, separator, _ = row.path.partition('/')
            if separator and folder in member_ids and row.tags:
                items.append(TaggedItem(row.path, row.kind, row.work_id, tuple(dict.fromkeys(row.tags))))
    except (OSError, RecordError):
        raise TagBrowseUnavailable('The canonical record store is unavailable.') from None
    return TagMembership(tuple(sorted(items, key=lambda item: item.path)), unreadable,
                         tuple(sorted(member_ids.difference(store.folders))))


def page_tags(membership: TagMembership, *, tag: str | None = None, kinds: Iterable[str] | None = None,
              offset: int = 0, limit: int = PAGE_SIZE) -> dict:
    """Page one tag from the same read as its counts. Totals cover readable records only."""
    if type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= PAGE_SIZE:
        raise ValueError('Invalid tag page.')
    if tag is not None and not isinstance(tag, str):
        raise ValueError('Invalid tag.')
    selected_kinds = frozenset(KIND_EXTENSIONS if kinds is None else kinds)
    if not selected_kinds or not selected_kinds <= KIND_EXTENSIONS.keys():
        raise ValueError('Invalid item kinds.')

    unavailable = frozenset(membership.unavailable_folders)
    totals, away_totals, not_checked = Counter(), Counter(), Counter()
    by_kind = dict.fromkeys(KIND_EXTENSIONS, 0)
    matches = []
    for item in membership.items:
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
        'notChecked': dict(not_checked),
        'items': [{'path': item.path, 'kind': item.kind, 'workId': item.work_id} for item in matches[offset:end]],
        'nextOffset': end if end < len(matches) else None,
    }
