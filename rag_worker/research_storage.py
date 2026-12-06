"""Interpretations live separately from source tables; internal snapshots never cross the API."""
import copy
import json
import time
from .storage import database
from .desktop_config import DesktopError


# Layout: the operation row holds a small header (state, request, coverage, claims,
# provenance) and the immutable snapshot, written once when scope is captured.
# Readings are appended one row each; evidence is the snapshot's public projection.
# Rows saved before this layout carry judgements/evidence inside the header and
# remain readable; their first save moves the readings into the append table.
STORED_APART = ('judgements', 'evidence')


def migrate_research(db):
    db.execute('''CREATE TABLE IF NOT EXISTS research_operations (
        id TEXT PRIMARY KEY, state TEXT NOT NULL, updated REAL NOT NULL,
        result TEXT NOT NULL, snapshot TEXT NOT NULL)''')
    db.execute('''CREATE TABLE IF NOT EXISTS research_judgements (
        result_id TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL,
        PRIMARY KEY(result_id, id), UNIQUE(result_id, seq))''')


def _header(result):
    return json.dumps({key: value for key, value in result.items() if key not in STORED_APART})


def _append(db, result_id, judgement):
    db.execute('''INSERT OR IGNORE INTO research_judgements VALUES(?,
        (SELECT COALESCE(MAX(seq), -1) + 1 FROM research_judgements WHERE result_id=?), ?, ?)''',
               (result_id, result_id, judgement['id'], json.dumps(judgement)))


def save_result(result, snapshot=None):
    """Write the header; the snapshot only when given (creation and scope capture)."""
    result['updated'] = time.time()
    with database() as db:
        migrate_research(db)
        if snapshot is None:
            changed = db.execute('UPDATE research_operations SET state=?,updated=?,result=? WHERE id=?',
                                 (result['state'], result['updated'], _header(result), result['id'])).rowcount
            if not changed:
                raise DesktopError('Research result is unavailable. Choose a saved research result.')
        else:
            db.execute('''INSERT INTO research_operations VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
                state=excluded.state, updated=excluded.updated, result=excluded.result, snapshot=excluded.snapshot''',
                       (result['id'], result['state'], result['updated'], _header(result), json.dumps(snapshot)))
        stored = {row[0] for row in db.execute('SELECT id FROM research_judgements WHERE result_id=?', (result['id'],))}
        for judgement in result.get('judgements', []):
            if judgement['id'] not in stored:
                _append(db, result['id'], judgement)


def append_judgement(result, judgement):
    """One accepted reading: append it and update the small header atomically."""
    result['updated'] = time.time()
    with database() as db:
        migrate_research(db)
        _append(db, result['id'], judgement)
        changed = db.execute('UPDATE research_operations SET state=?,updated=?,result=? WHERE id=?',
                             (result['state'], result['updated'], _header(result), result['id'])).rowcount
        if not changed:
            raise DesktopError('Research result is unavailable. Choose a saved research result.')


def load_result(result_id):
    unavailable = 'Research result is unavailable. Choose a saved research result.'
    with database() as db:
        migrate_research(db)
        db.execute('BEGIN')
        row = db.execute('SELECT result,snapshot FROM research_operations WHERE id=?', (result_id,)).fetchone()
        if not row:
            raise DesktopError(unavailable)
        try:
            result, snapshot = json.loads(row['result']), json.loads(row['snapshot'])
            if not isinstance(result, dict) or result.get('id') != result_id or not isinstance(snapshot, dict):
                raise DesktopError(unavailable)
            if 'judgements' not in result:
                result['judgements'] = [json.loads(v[0]) for v in db.execute(
                    'SELECT value FROM research_judgements WHERE result_id=? ORDER BY seq', (result_id,))]
            if 'evidence' not in result:
                result['evidence'] = [chunk['public'] for chunk in snapshot.get('chunks', [])]
        except (ValueError, TypeError, KeyError) as error:
            raise DesktopError(unavailable) from error
        for key in STORED_APART:
            items = result[key]
            if not isinstance(items, list) or not all(isinstance(item, dict) for item in items):
                raise DesktopError(unavailable)
    return result, snapshot

def inspect_result(result_id):
    result, _ = load_result(result_id)
    return copy.deepcopy(result)


# SQLite CASE short-circuits: never apply JSON paths to an unreadable header.
_PROJECTABLE = """CASE WHEN json_valid(result)
    THEN json_type(result) = 'object' AND json_extract(result, '$.id') = id
    ELSE 0 END"""


def _projection(keys):
    # JSON1 extracts only the public projection; history/progress never allocate
    # every source span and reading record for each stored operation.
    return "json_object(" + ','.join("'" + key + "',json_extract(result,'$." + key + "')" for key in keys) + ")"


def list_results():
    with database() as db:
        migrate_research(db)
        query = _projection(('id', 'state', 'request', 'created', 'updated', 'coverage'))
        rows = db.execute(f'SELECT {query} FROM research_operations WHERE {_PROJECTABLE} '
                          'ORDER BY updated DESC LIMIT 100').fetchall()
    return [json.loads(row[0]) for row in rows]


def inspect_progress(result_id):
    with database() as db:
        query = _projection(('id', 'state', 'coverage', 'message', 'updated'))
        row = db.execute(f'SELECT {query} FROM research_operations WHERE id=? AND {_PROJECTABLE}',
                         (result_id,)).fetchone()
    if not row:
        raise DesktopError('Research result is unavailable.')
    return json.loads(row[0])


def _invalid_constant(value):
    raise ValueError(f'Invalid JSON constant: {value}')


def recover_results():
    with database() as db:
        migrate_research(db)
        rows = db.execute("SELECT id,result FROM research_operations WHERE state IN ('queued','running')").fetchall()
    for row in rows:
        try:
            value = json.loads(row['result'], parse_constant=_invalid_constant)
        except (TypeError, ValueError, RecursionError):
            continue
        if not isinstance(value, dict) or value.get('id') != row['id']:
            continue
        judgements = value.get('judgements', [])
        if not isinstance(judgements, list) or any(
            not isinstance(item, dict) or not isinstance(item.get('id'), str) for item in judgements
        ):
            continue
        value.update(state='interrupted', message='Research was interrupted. Resume to reuse completed judgements after checking the original scope and destination.')
        try:
            # Old-layout headers still carry their readings; save_result moves them.
            save_result(value)
        except (UnicodeEncodeError, RecursionError):
            # A parsed row can still fail UTF-8 binding or re-encoding.
            continue
