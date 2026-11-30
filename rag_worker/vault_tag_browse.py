"""Read the person-made tag membership of a vault from its canonical records."""
from dataclasses import dataclass
from typing import Iterable

from .vault_record import RebuildProblem, RecordStore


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


def read_tag_membership(store: RecordStore, members: Iterable[str]) -> TagMembership:
    """Scan an open record store for the folder IDs supplied by trusted vault authority."""
    member_ids = frozenset(members)
    items = []
    unreadable = 0
    for row in store.rebuild():
        if isinstance(row, RebuildProblem):
            if row.record == '.' or row.record.split('/', 1)[0] in member_ids:
                unreadable += 1
            continue
        folder, separator, _ = row.path.partition('/')
        if separator and folder in member_ids and row.tags:
            items.append(TaggedItem(row.path, row.kind, row.work_id, row.tags))
    return TagMembership(tuple(sorted(items, key=lambda item: item.path)), unreadable)
