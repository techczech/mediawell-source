"""Interpretations live separately from source tables; internal snapshots never cross the API."""
import copy
import json
import time
from .storage import database
from .desktop_config import DesktopError


def migrate_research(db):
    db.execute('''CREATE TABLE IF NOT EXISTS research_operations (
        id TEXT PRIMARY KEY, state TEXT NOT NULL, updated REAL NOT NULL,
        result TEXT NOT NULL, snapshot TEXT NOT NULL)''')


def save_result(result, snapshot):
    result['updated'] = time.time()
    with database() as db:
        migrate_research(db)
        db.execute('INSERT OR REPLACE INTO research_operations VALUES(?,?,?,?,?)',
                   (result['id'], result['state'], result['updated'], json.dumps(result), json.dumps(snapshot)))


def load_result(result_id):
    with database() as db:
        migrate_research(db)
        row = db.execute('SELECT result,snapshot FROM research_operations WHERE id=?', (result_id,)).fetchone()
    if not row:
        raise DesktopError('Research result is unavailable. Choose a saved research result.')
    return json.loads(row['result']), json.loads(row['snapshot'])


def inspect_result(result_id):
    result, _ = load_result(result_id)
    return copy.deepcopy(result)


def _projection(keys):
    # JSON1 extracts only the public projection; history/progress never allocate
    # every source span and reading record for each stored operation.
    return "json_object(" + ','.join("'" + key + "',json_extract(result,'$." + key + "')" for key in keys) + ")"


def list_results():
    with database() as db:
        migrate_research(db)
        query = _projection(('id', 'state', 'request', 'created', 'updated', 'coverage'))
        rows = db.execute('SELECT ' + query + ' FROM research_operations ORDER BY updated DESC LIMIT 100').fetchall()
    return [json.loads(row[0]) for row in rows]


def inspect_progress(result_id):
    with database() as db:
        query = _projection(('id', 'state', 'coverage', 'message', 'updated'))
        row = db.execute('SELECT ' + query + ' FROM research_operations WHERE id=?', (result_id,)).fetchone()
    if not row:
        raise DesktopError('Research result is unavailable.')
    return json.loads(row[0])


def recover_results():
    with database() as db:
        migrate_research(db)
        rows = db.execute("SELECT result,snapshot FROM research_operations WHERE state IN ('queued','running')").fetchall()
    for row in rows:
        value = json.loads(row['result'])
        value.update(state='interrupted', message='Research was interrupted. Resume to reuse completed judgements after checking the original scope and destination.')
        save_result(value, json.loads(row['snapshot']))
