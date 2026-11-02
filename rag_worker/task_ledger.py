"""Where a run has got to, in the vault's own index (the tables here, opened with `using(id)`).

Run state is not knowledge: it lives in the index, not the record, because a record save keeps a
previous version and one for every item of every run would fill the record folder. Losing it loses
progress and nothing else: the record still knows what was done, so a new run skips those items
without asking a model again.

These tables are not catalogue content, so writing them is not the second writer that
docs/plans/2026-10-31-mediawell-screen-redesign/note-22-one-index-per-vault-obstacles.md rules out.
The worker writes a run while it holds the job; the engine writes one only when no worker has it.
"""
from contextlib import contextmanager
import json
import secrets

from .storage import database
from .vault_record import _now

SCHEMA = (
    '''CREATE TABLE IF NOT EXISTS task_runs (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL, mode TEXT NOT NULL, state TEXT NOT NULL, reason TEXT,
        plan TEXT NOT NULL, planned INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, finished_at TEXT)''',
    '''CREATE TABLE IF NOT EXISTS task_run_items (
        run_id TEXT NOT NULL REFERENCES task_runs(id), seq INTEGER NOT NULL, candidate INTEGER NOT NULL,
        path TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', reason TEXT, result TEXT,
        PRIMARY KEY (run_id, seq, candidate))''',
    'CREATE INDEX IF NOT EXISTS task_run_item_state ON task_run_items(run_id, state)',
    'CREATE TABLE IF NOT EXISTS task_measures (model TEXT NOT NULL, kind TEXT NOT NULL, seconds REAL NOT NULL, at TEXT NOT NULL)',
    'CREATE INDEX IF NOT EXISTS task_measure_model ON task_measures(model, kind)',
    'CREATE TABLE IF NOT EXISTS task_seen (task_id TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (task_id, path))',
)
ACTIVE = ('starting', 'running')
RESUMABLE = ('queued', 'paused', 'waiting')
MEASURES_KEPT = 50
BASELINE = ''   # the row in task_seen that says a task's baseline has been taken


@contextmanager
def _db():
    with database() as db:
        for statement in SCHEMA:
            db.execute(statement)
        yield db


def _run(row):
    return dict(row) | {'plan': json.loads(row['plan'])}


def new_run(task_id, mode, plan, state):
    run_id = secrets.token_hex(16)
    with _db() as db:
        db.execute('INSERT INTO task_runs(id,task_id,mode,state,plan,created_at) VALUES(?,?,?,?,?,?)',
                   (run_id, task_id, mode, state, json.dumps(plan), _now()))
    return run_id


def run(run_id):
    with _db() as db:
        row = db.execute('SELECT * FROM task_runs WHERE id=?', (run_id,)).fetchone()
    return None if row is None else _run(row)


def runs(task_id=None, states=None, mode=None):
    query, values = 'SELECT * FROM task_runs WHERE 1=1', []
    if task_id is not None:
        query += ' AND task_id=?'
        values.append(task_id)
    if states is not None:
        query += f" AND state IN ({','.join('?' for _ in states)})"
        values += states
    if mode is not None:
        query += ' AND mode=?'
        values.append(mode)
    with _db() as db:
        return [_run(row) for row in db.execute(query + ' ORDER BY rowid', values)]


def set_state(run_id, state, reason=None):
    finished = _now() if state in ('finished', 'stopped', 'refused') else None
    with _db() as db:
        db.execute('UPDATE task_runs SET state=?,reason=?,finished_at=? WHERE id=?', (state, reason, finished, run_id))


def set_trigger(run_id, trigger):
    with _db() as db:
        row = db.execute('SELECT plan FROM task_runs WHERE id=?', (run_id,)).fetchone()
        db.execute('UPDATE task_runs SET plan=? WHERE id=?', (json.dumps(json.loads(row['plan']) | {'trigger': trigger}), run_id))


def plan_items(run_id, entries, candidates, seen_task=None):
    """The items of a run, once: a resumed run keeps the plan it made. For a run on new files, the
    same transaction counts them as seen, so they cannot start a second run."""
    with _db() as db:
        db.execute('BEGIN IMMEDIATE')
        if db.execute('SELECT planned FROM task_runs WHERE id=?', (run_id,)).fetchone()['planned']:
            return
        db.executemany('INSERT INTO task_run_items(run_id,seq,candidate,path,kind) VALUES(?,?,?,?,?)',
                       [(run_id, seq, candidate, entry.path, entry.kind)
                        for seq, entry in enumerate(entries) for candidate in range(candidates)])
        if seen_task is not None:
            db.executemany('INSERT OR IGNORE INTO task_seen VALUES(?,?)', [(seen_task, entry.path) for entry in entries])
        db.execute('UPDATE task_runs SET planned=1 WHERE id=?', (run_id,))


def pending(run_id):
    with _db() as db:
        return [dict(row) for row in db.execute(
            "SELECT * FROM task_run_items WHERE run_id=? AND state='pending' ORDER BY seq,candidate", (run_id,))]


def finish_item(row, state, reason=None, result=None):
    with _db() as db:
        db.execute('UPDATE task_run_items SET state=?,reason=?,result=? WHERE run_id=? AND seq=? AND candidate=?',
                   (state, reason, None if result is None else json.dumps(result), row['run_id'], row['seq'], row['candidate']))


def counts(run_id):
    with _db() as db:
        found = {row['state']: row['n'] for row in db.execute(
            'SELECT state,count(*) n FROM task_run_items WHERE run_id=? GROUP BY state', (run_id,))}
    return {state: found.get(state, 0) for state in ('pending', 'done', 'skipped', 'failed')}


def failures(run_id, limit, offset):
    with _db() as db:
        return [dict(row) for row in db.execute(
            "SELECT path,reason FROM task_run_items WHERE run_id=? AND state='failed' ORDER BY seq,candidate LIMIT ? OFFSET ?",
            (run_id, limit, offset))]


def items(run_id):
    with _db() as db:
        rows = db.execute('SELECT seq,candidate,path,kind,state,reason,result FROM task_run_items WHERE run_id=? ORDER BY seq,candidate', (run_id,)).fetchall()
    return [dict(row) | {'result': json.loads(row['result']) if row['result'] else None} for row in rows]


def measure(model, kind, seconds):
    with _db() as db:
        db.execute('INSERT INTO task_measures VALUES(?,?,?,?)', (model, kind, seconds, _now()))
        db.execute('''DELETE FROM task_measures WHERE model=? AND kind=? AND rowid NOT IN
                      (SELECT rowid FROM task_measures WHERE model=? AND kind=? ORDER BY rowid DESC LIMIT ?)''',
                   (model, kind, model, kind, MEASURES_KEPT))


def measures(model):
    with _db() as db:
        found = {}
        for row in db.execute('SELECT kind,seconds FROM task_measures WHERE model=?', (model,)):
            found.setdefault(row['kind'], []).append(row['seconds'])
    return found


def seen(task_id):
    """The paths a task has seen, or None before its baseline has been taken."""
    with _db() as db:
        paths = {row['path'] for row in db.execute('SELECT path FROM task_seen WHERE task_id=?', (task_id,))}
    if BASELINE not in paths:
        return None
    return paths - {BASELINE}


def mark_seen(task_id, paths, *, baseline=False):
    with _db() as db:
        db.executemany('INSERT OR IGNORE INTO task_seen VALUES(?,?)',
                       [(task_id, path) for path in paths] + ([(task_id, BASELINE)] if baseline else []))
