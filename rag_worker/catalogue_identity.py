"""Catalogue fingerprints of research snapshots. Standard library only.

The research engine and the application-support migration (which runs with the
bundled base interpreter, before the managed runtime exists) share this exact
computation, so a relocated catalogue is judged by the same rule as a live one.
"""
import hashlib
import json

MAX_SOURCES = 512


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def catalogue_rows(db, ids):
    # Explicit identities only: no catalogue prefix can silently drop a source.
    if not ids:
        return []
    return db.execute('SELECT * FROM recordings WHERE id IN (' + ','.join('?' for _ in ids) + ') ORDER BY id', list(ids)).fetchall()


def legacy_rows(db, ids):
    # Snapshots saved before scope identities were recorded fingerprinted the
    # first 513 catalogue rows for whole-library asks. Keep them checkable.
    if not ids:
        return db.execute('SELECT * FROM recordings ORDER BY id LIMIT ?', (MAX_SOURCES + 1,)).fetchall()
    return catalogue_rows(db, ids)


def catalogue_fingerprint(db, ids, rows=None):
    rows = catalogue_rows(db, ids) if rows is None else rows
    records = []
    for row in rows:
        passages = db.execute('SELECT id,start,end,text,frame FROM passages WHERE recording_id=? ORDER BY start,id', (row['id'],)).fetchall()
        records.append([dict(row), [dict(p) for p in passages]])
    return digest(records)


def scope_fingerprint(db, snapshot):
    if 'scope_ids' in snapshot:
        return catalogue_fingerprint(db, snapshot['scope_ids'])
    return catalogue_fingerprint(db, None, legacy_rows(db, snapshot['source_ids']))
