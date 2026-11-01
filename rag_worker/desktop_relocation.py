"""Relocate a staged copy of an app-owned catalogue to its new support folder.

Run only by the application-support migration, with the bundled base interpreter
(standard library only), on a private staged copy: never on the original. Reads one
JSON plan on stdin and writes one JSON result on stdout; neither contains catalogue
text. Paths inside the old support folder (frames, ZIP-extracted copies, teaching
seed copies) are app-owned and are rewritten to the same place in the new folder.
External originals, identifiers, hashes, text and vectors are never changed, and
the result proves it by digesting them before and after.

Research snapshots name the same app-owned files and bind them to inode stats. A
copy has new inodes, so a rewritten reference drops its stat: freshness falls back
to the content hash the snapshot already records. A scope fingerprint that matched
the old catalogue is recomputed for the relocated one, with the engine's own rule;
one that was already stale stays stale.
"""
import fcntl
import hashlib
import json
import os
import sqlite3
import sys

from .catalogue_identity import scope_fingerprint


class Refused(Exception):
    """Fixed reason codes only: no paths or catalogue content."""


def _tables(db):
    return {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def _identity(db, tables):
    # Everything except app-owned locations: identifiers, hashes, text, times and vectors.
    sha = hashlib.sha256()
    counts = {'recordings': 0, 'passages': 0, 'vectors': 0, 'research': 0}
    if 'recordings' in tables:
        for row in db.execute('SELECT id, sha256 FROM recordings ORDER BY id'):
            counts['recordings'] += 1
            sha.update(json.dumps([row[0], row[1]]).encode() + b'\n')
    if 'passages' in tables:
        for row in db.execute('SELECT id, recording_id, start, "end", text, text_vector, frame_vector FROM passages ORDER BY id'):
            counts['passages'] += 1
            counts['vectors'] += (row[5] is not None) + (row[6] is not None)
            sha.update(json.dumps([row[0], row[1], row[2], row[3], row[4]]).encode())
            for blob in row[5:]:
                sha.update(b'-' if blob is None else hashlib.sha256(blob).digest())
            sha.update(b'\n')
    for table in ('research_operations', 'research_judgements'):
        if table in tables:
            for row in db.execute(f'SELECT * FROM {table} ORDER BY 1, 2'):
                values = list(row)
                if table == 'research_operations':
                    counts['research'] += 1
                    values = values[:4]  # the snapshot is relocated; result/state are not
                sha.update(json.dumps(values, ensure_ascii=False).encode() + b'\n')
    return sha.hexdigest(), counts


def _moved(value, old):
    return isinstance(value, str) and value.startswith(old)


def _relocate_snapshot(snapshot, old, new):
    changed = False
    for chunk in snapshot.get('chunks', []):
        if _moved(chunk.get('frame'), old):
            chunk['frame'] = new + chunk['frame'][len(old):]
            chunk['frame_stat'] = None
            changed = True
    for source in snapshot.get('sources', []):
        if _moved(source.get('path'), old):
            source['path'] = new + source['path'][len(old):]
            source['stat'] = None
            changed = True
    return changed


def _check(db):
    if [tuple(row) for row in db.execute('PRAGMA integrity_check').fetchall()] != [('ok',)]:
        raise Refused('database-integrity')


def _rewrite(db, tables, old, new):
    size, moved = len(old), {'sources': 0, 'frames': 0}
    if 'recordings' in tables:
        moved['sources'] = db.execute('UPDATE recordings SET path = ? || substr(path, ?) WHERE substr(path, 1, ?) = ?',
                                      (new, size + 1, size, old)).rowcount
    if 'passages' in tables:
        moved['frames'] = db.execute('UPDATE passages SET frame = ? || substr(frame, ?) WHERE substr(frame, 1, ?) = ?',
                                     (new, size + 1, size, old)).rowcount
    return moved


def _remaining(db, tables, snapshots, old):
    size, left = len(old), 0
    if 'recordings' in tables:
        left += db.execute('SELECT COUNT(*) FROM recordings WHERE substr(path, 1, ?) = ?', (size, old)).fetchone()[0]
    if 'passages' in tables:
        left += db.execute('SELECT COUNT(*) FROM passages WHERE substr(frame, 1, ?) = ?', (size, old)).fetchone()[0]
    for _, snapshot, _ in snapshots:
        if isinstance(snapshot, dict):
            left += sum(_moved(c.get('frame'), old) for c in snapshot.get('chunks', []))
            left += sum(_moved(s.get('path'), old) for s in snapshot.get('sources', []))
    return left


def relocate(path, old_roots, new_root):
    """old_roots: the old folder's spellings (as given and resolved); new_root: the new folder, resolved."""
    olds = sorted({root.rstrip('/') + '/' for root in old_roots}, key=len, reverse=True)
    new = new_root.rstrip('/') + '/'
    if not olds or new in olds or not new.startswith('/') or any(not old.startswith('/') or new.startswith(old) for old in olds):
        raise Refused('invalid-plan')
    # Only a copy is ever relocated. Resolved, so a link cannot make the original look like one.
    resolved = os.path.realpath(path)
    if any(resolved.startswith(os.path.realpath(old) + '/') for old in olds):
        raise Refused('invalid-plan')
    db = sqlite3.connect(path, isolation_level=None)
    db.row_factory = sqlite3.Row
    try:
        _check(db)
        tables = _tables(db)
        before, counts = _identity(db, tables)
        snapshots = []
        if 'research_operations' in tables:
            for row in db.execute('SELECT id, snapshot FROM research_operations ORDER BY id'):
                snapshot = json.loads(row['snapshot'])
                current = isinstance(snapshot, dict) and 'scope_fingerprint' in snapshot and \
                    scope_fingerprint(db, snapshot) == snapshot['scope_fingerprint']
                snapshots.append((row['id'], snapshot, current))
        db.execute('BEGIN IMMEDIATE')
        try:
            moved = {'sources': 0, 'frames': 0, 'snapshots': 0, 'recertified': 0}
            for old in olds:
                for key, count in _rewrite(db, tables, old, new).items():
                    moved[key] += count
            for result_id, snapshot, current in snapshots:
                if not isinstance(snapshot, dict):
                    continue
                changed = False
                for old in olds:
                    changed = _relocate_snapshot(snapshot, old, new) or changed
                if current and moved['sources'] + moved['frames']:
                    fingerprint = scope_fingerprint(db, snapshot)
                    if fingerprint != snapshot['scope_fingerprint']:
                        snapshot['scope_fingerprint'] = fingerprint
                        moved['recertified'] += 1
                        changed = True
                if changed:
                    moved['snapshots'] += 1
                    db.execute('UPDATE research_operations SET snapshot=? WHERE id=?', (json.dumps(snapshot), result_id))
            if any(_remaining(db, tables, snapshots, old) for old in olds):
                raise Refused('relocation-incomplete')
            db.execute('COMMIT')
        except BaseException:
            db.execute('ROLLBACK')
            raise
        after, _ = _identity(db, tables)
        if after != before:
            raise Refused('identity-changed')
        # One self-contained file: the copied write-ahead log is folded in.
        busy = db.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()[0]
        if busy:
            raise Refused('database-busy')
        _check(db)
        return {'identity': before, **counts, **moved}
    finally:
        db.close()


def held(paths):
    """Whether a live engine holds any of these existing lock files.

    Read-only descriptors and a released non-blocking probe: no byte of the old
    folder changes, and a missing lock file is never created."""
    for path in paths:
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
        except FileNotFoundError:
            continue
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(fd, fcntl.LOCK_UN)
        except BlockingIOError:
            return True
        finally:
            os.close(fd)
    return False


def main():
    try:
        plan = json.loads(sys.stdin.read(1024 * 1024))
        if 'locks' in plan:
            print(json.dumps({'ok': True, 'held': held(plan['locks'])}))
            return
        for verb in ('backup', 'clone_probe', 'compare', 'counts', 'rebind'):
            if verb in plan:
                from . import catalogue_copy
                print(json.dumps({'ok': True, **getattr(catalogue_copy, verb)(**plan[verb])}))
                return
        results = [relocate(item['path'], item['old_roots'], item['new_root']) for item in plan['databases']]
        print(json.dumps({'ok': True, 'databases': results}))
    except Refused as error:
        print(json.dumps({'ok': False, 'error': str(error)}))
        sys.exit(1)
    except (sqlite3.Error, ValueError, KeyError, TypeError, OSError):
        print(json.dumps({'ok': False, 'error': 'database-unreadable'}))
        sys.exit(1)


if __name__ == '__main__':
    main()
