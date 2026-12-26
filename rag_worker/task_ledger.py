"""Where a run has got to, in the vault's own index (the tables here, opened with `using(id)`).

Run state is not knowledge: it lives in the index, not the record, because a record save keeps a
previous version and one for every item of every run would fill the record folder. Losing it loses
progress and nothing else: the record still knows what was done, so a new run skips those items
without asking a model again.

These tables are not catalogue content, so writing them is not the second writer that
docs/plans/2026-10-31-mediawell-screen-redesign/note-22-one-index-per-vault-obstacles.md rules out.
The worker writes a run while it holds the job; the engine writes one only when no worker has it.
"""
from contextlib import ExitStack, contextmanager, nullcontext
import json
import secrets
import sqlite3
import stat
import threading

from .storage import CATALOGUE, database, index_root
from .vault_record import _now

COMPARISON_PAGE = '''CREATE TABLE IF NOT EXISTS task_comparison_page (
    run_id TEXT PRIMARY KEY NOT NULL REFERENCES task_runs(id), fingerprint TEXT NOT NULL,
    raster BLOB NOT NULL, mime TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL)'''

SCHEMA = (
    '''CREATE TABLE IF NOT EXISTS task_runs (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL, mode TEXT NOT NULL, state TEXT NOT NULL, reason TEXT,
        plan TEXT NOT NULL, planned INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, finished_at TEXT)''',
    'CREATE INDEX IF NOT EXISTS task_run_task_mode ON task_runs(task_id, mode)',
    '''CREATE TABLE IF NOT EXISTS task_run_items (
        run_id TEXT NOT NULL REFERENCES task_runs(id), seq INTEGER NOT NULL, candidate INTEGER NOT NULL,
        path TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', reason TEXT, result TEXT,
        attempt INTEGER, page INTEGER, source_revision TEXT,
        PRIMARY KEY (run_id, seq, candidate))''',
    'CREATE INDEX IF NOT EXISTS task_run_item_state ON task_run_items(run_id, state)',
    'CREATE TABLE IF NOT EXISTS task_pdf_counts (path TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, pages INTEGER NOT NULL)',
    COMPARISON_PAGE,
    'CREATE TABLE IF NOT EXISTS task_measures (model TEXT NOT NULL, kind TEXT NOT NULL, seconds REAL NOT NULL, at TEXT NOT NULL)',
    'CREATE INDEX IF NOT EXISTS task_measure_model ON task_measures(model, kind)',
    'CREATE TABLE IF NOT EXISTS task_seen (task_id TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (task_id, path))',
    # What one launch of a run may send: prepared by a worker, asked, granted, then live while a
    # worker holds it. The nonce is only its digest. Ending a question keeps spent page slots.
    'CREATE TABLE IF NOT EXISTS task_send_asks (run_id TEXT PRIMARY KEY, nonce TEXT NOT NULL, binding TEXT NOT NULL, state TEXT NOT NULL, left_out TEXT NOT NULL, at TEXT NOT NULL)',
    '''CREATE TABLE IF NOT EXISTS task_send_items (
        run_id TEXT NOT NULL, seq INTEGER NOT NULL, candidate INTEGER NOT NULL, path TEXT NOT NULL, kind TEXT NOT NULL,
        source TEXT NOT NULL, model TEXT NOT NULL, fingerprint TEXT NOT NULL, sent INTEGER NOT NULL DEFAULT 0, content_digest TEXT,
        page_scope TEXT, image_id TEXT, job_id TEXT, submission_rejected INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (run_id, seq, candidate))''',
    'CREATE INDEX IF NOT EXISTS task_send_run_sent ON task_send_items(run_id, sent)',
)
ACTIVE = ('starting', 'running', 'preparing')
RESUMABLE = ('queued', 'paused', 'waiting')
ITEM_STATES = ('pending', 'done', 'skipped', 'failed', 'incomplete')
MEASURES_KEPT = 50
BASELINE = ''   # the row in task_seen that says a task's baseline has been taken


_ENSURED = {}
_ENSURE_LIMIT = 512
_ENSURE_LOCK = threading.Lock()


def _database_key():
    # storage.database always opens this file. If it disappears, never cache that connection.
    try:
        path = (index_root() / CATALOGUE).resolve()
        info = path.stat()
    except OSError:
        return None
    return path, info.st_dev, info.st_ino


@contextmanager
def _db():
    with ExitStack() as stack:
        # Include the first switch to WAL on a new file, but never hold the lock across a caller's work.
        with _ENSURE_LOCK:
            db = stack.enter_context(database())
            key = _database_key()
            version = db.execute('PRAGMA schema_version').fetchone()[0]
            if key is None or not version or _ENSURED.get(key) != version:
                _ENSURED.pop(key, None)
                version = _ensure_version(db)
                if key is not None and version and key == _database_key():
                    if len(_ENSURED) >= _ENSURE_LIMIT:
                        _ENSURED.pop(next(iter(_ENSURED)))
                    _ENSURED[key] = version
        yield db


def _ensure_version(db):
    # A cold reader of a current ledger can still read while the worker is writing.
    db.execute('BEGIN')
    try:
        _ensure(db)
    except sqlite3.OperationalError as error:
        if getattr(error, 'sqlite_errorname', '') not in ('SQLITE_BUSY', 'SQLITE_BUSY_SNAPSHOT'):
            raise
        # Another process wrote while we needed to upgrade. Take the writer slot and recheck.
        db.rollback()
        db.execute('BEGIN IMMEDIATE')
        _ensure(db)
    # Capture the version we actually checked before another process can change it.
    version = db.execute('PRAGMA schema_version').fetchone()[0]
    db.commit()
    return version


def _ensure(db):
    for statement in SCHEMA:
        db.execute(statement)
    columns = {column['name'] for column in db.execute('PRAGMA table_info(task_send_items)')}
    for column, declaration in (
        ('content_digest', 'TEXT'), ('page_scope', 'TEXT'), ('image_id', 'TEXT'), ('job_id', 'TEXT'),
        ('submission_rejected', 'INTEGER NOT NULL DEFAULT 0'),
    ):
        if column not in columns:
            db.execute(f'ALTER TABLE task_send_items ADD COLUMN {column} {declaration}')

    columns = {column['name'] for column in db.execute('PRAGMA table_info(task_run_items)')}
    if 'attempt' not in columns:
        db.execute('ALTER TABLE task_run_items ADD COLUMN attempt INTEGER')
        db.execute(BACKFILL_ATTEMPTS)
    if 'page' not in columns:
        db.execute('ALTER TABLE task_run_items ADD COLUMN page INTEGER')
    if 'source_revision' not in columns:
        db.execute('ALTER TABLE task_run_items ADD COLUMN source_revision TEXT')
    db.execute('CREATE INDEX IF NOT EXISTS task_run_item_attempt ON task_run_items(attempt)')

    if any(column['name'] == 'slot' for column in db.execute('PRAGMA table_info(task_comparison_page)')):
        # A sample view cannot survive an upgrade. Keep its readings and discard its old raster.
        db.execute('DROP TABLE task_comparison_page')
        db.execute(COMPARISON_PAGE)


# `attempt` rises each time an item settles. Pending items have no attempt. An index from before it
# was kept numbers its finished items 1, 2, 3… in run order (the run's rowid, then the item's place in it),
# so the order it had is kept, the numbers stay small, and every later attempt comes after.
# The backfill is one statement over a per-vault ledger (items × runs rows; 300,000 rows take about 4 s here),
# far inside the 30 s busy timeout, so it runs at open rather than as a separate coordinated step. Opening a
# migrated ledger with an older version works (the column is nullable), but attempts that version finishes are not
# numbered; downgrade-then-upgrade ordering is not supported.
BACKFILL_ATTEMPTS = ('UPDATE task_run_items SET attempt = ordered.n FROM (SELECT i.rowid AS item, '
                     'row_number() OVER (ORDER BY r.rowid, i.seq) AS n FROM task_run_items i JOIN task_runs r ON r.id = i.run_id '
                     "WHERE i.state != 'pending') AS ordered WHERE task_run_items.rowid = ordered.item")
NEXT_ATTEMPT = '(SELECT coalesce(max(attempt), 0) + 1 FROM task_run_items)'


def _run(row):
    return dict(row) | {'plan': json.loads(row['plan'])}


def pdf_count(path, fingerprint):
    with _db() as db:
        row = db.execute('SELECT pages FROM task_pdf_counts WHERE path=? AND fingerprint=?', (path, fingerprint)).fetchone()
    return row['pages'] if row else None


def remember_pdf_count(path, fingerprint, pages):
    with _db() as db:
        db.execute('INSERT OR REPLACE INTO task_pdf_counts VALUES(?,?,?)', (path, fingerprint, pages))


def new_run(task_id, mode, plan, state):
    run_id = secrets.token_hex(16)
    with _db() as db:
        db.execute('INSERT INTO task_runs(id,task_id,mode,state,plan,created_at) VALUES(?,?,?,?,?,?)',
                   (run_id, task_id, mode, state, json.dumps(plan), _now()))
    return run_id


def retry_page_question(run_id):
    """Only the latest stopped run of this sample can start a successor."""
    retry_id = secrets.token_hex(16)
    with _db() as db:
        created = db.execute("""INSERT INTO task_runs(id,task_id,mode,state,plan,created_at)
            SELECT ?, previous.task_id, previous.mode, 'preparing', previous.plan, ?
            FROM task_runs previous WHERE previous.id=? AND previous.state='stopped'
            AND NOT EXISTS (
                SELECT 1 FROM task_runs newer WHERE newer.task_id=previous.task_id
                AND newer.mode=previous.mode AND newer.rowid>previous.rowid
                AND json_extract(newer.plan,'$.vault_id')=json_extract(previous.plan,'$.vault_id')
                AND json_extract(newer.plan,'$.sample_of') IS json_extract(previous.plan,'$.sample_of')
            )""", (retry_id, _now(), run_id)).rowcount
    return retry_id if created else None


def run(run_id):
    with _db() as db:
        row = db.execute('SELECT * FROM task_runs WHERE id=?', (run_id,)).fetchone()
    return None if row is None else _run(row)


def runs(task_id=None, states=None, mode=None, vault_id=None, *, include_legacy=False):
    """Filter to runs naming this vault. History readers also see old plans with no vault ID in this vault's index."""
    query, values = 'SELECT * FROM task_runs WHERE 1=1', []
    if vault_id is not None:
        query += f" AND {_IN_VAULT_HISTORY if include_legacy else _OF_VAULT}"
        values.append(vault_id)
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


def set_state(run_id, state, reason=None, *, keep_comparison=False, unless_question_ended=False, db=None):
    finished = _now() if state in ('finished', 'stopped', 'refused') else None
    with (_db() if db is None else nullcontext(db)) as connection:
        changed = connection.execute("""UPDATE task_runs SET state=?,reason=?,finished_at=? WHERE id=?
            AND (NOT ? OR NOT EXISTS (SELECT 1 FROM task_send_asks WHERE run_id=? AND state='ended'))""",
                                     (state, reason, finished, run_id, unless_question_ended, run_id)).rowcount
        if changed and state in ('stopped', 'refused') and not keep_comparison:
            connection.execute('DELETE FROM task_comparison_page WHERE run_id=?', (run_id,))


def set_trigger(run_id, trigger):
    with _db() as db:
        row = db.execute('SELECT plan FROM task_runs WHERE id=?', (run_id,)).fetchone()
        db.execute('UPDATE task_runs SET plan=? WHERE id=?', (json.dumps(json.loads(row['plan']) | {'trigger': trigger}), run_id))


def plan_items(run_id, entries, candidates, seen_task=None, *, unless_question_ended=False):
    """The items of a run, once: a resumed run keeps the plan it made. For a run on new files, the
    same transaction counts them as seen, so they cannot start a second run."""
    with _db() as db:
        db.execute('BEGIN IMMEDIATE')
        if unless_question_ended and _question_ended(db, run_id):
            return
        run = db.execute('SELECT planned,plan FROM task_runs WHERE id=?', (run_id,)).fetchone()
        if run['planned']:
            return
        db.executemany('INSERT INTO task_run_items(run_id,seq,candidate,path,kind,page,source_revision,reason) VALUES(?,?,?,?,?,?,?,?)',
                       ((run_id, seq, candidate, entry.path, entry.kind, getattr(entry, 'page', None),
                         getattr(entry, 'source_revision', None), getattr(entry, 'reason', None))
                        for seq, entry in enumerate(entries) for candidate in range(candidates)))
        if candidates == 2:
            initial_side = json.loads(run['plan']).get('comparison_initial_side')
            if initial_side is not None:
                db.execute("UPDATE task_run_items SET state='failed',reason=? WHERE run_id=? AND candidate<>?",
                           ('You stopped this reading.', run_id, initial_side))
        if seen_task is not None:
            db.executemany('INSERT OR IGNORE INTO task_seen VALUES(?,?)', [(seen_task, entry.path) for entry in entries])
        db.execute('UPDATE task_runs SET planned=1 WHERE id=?', (run_id,))


def queue_comparison_candidate(run_id, candidate):
    """Retry A or replace/retry B on the one source already planned for A."""
    with _db() as db:
        db.execute('BEGIN IMMEDIATE')
        run = db.execute('SELECT * FROM task_runs WHERE id=?', (run_id,)).fetchone()
        if run is None or run['state'] not in ('finished', 'stopped', 'paused'):
            return False
        plan = json.loads(run['plan'])
        columns = plan['candidates']
        side = 0 if candidate['model'] == columns[0]['model'] else 1
        old = db.execute('SELECT * FROM task_run_items WHERE run_id=? AND seq=0 AND candidate=?',
                         (run_id, side)).fetchone()
        if old is not None:
            if side == 0 and old['state'] not in ('failed', 'pending'):
                return False
            if old['state'] == 'done' and columns[side]['model'] == candidate['model']:
                return False
            slot = db.execute('SELECT * FROM task_send_items WHERE run_id=? AND seq=0 AND candidate=?',
                              (run_id, side)).fetchone()
            if (slot is not None and slot['sent'] and slot['page_scope'] and not slot['submission_rejected']
                    and slot['job_id'] != '' and old['state'] not in ('done', 'skipped', 'incomplete')):
                # A fresh grant cannot reuse this slot. Keep the uncertainty for the next question.
                prior = plan.setdefault('comparison_uncertain', [])
                ref = {'source': slot['source'], 'id': slot['model']}
                if ref not in prior:
                    prior.append(ref)
            db.execute('DELETE FROM task_send_items WHERE run_id=? AND seq=0 AND candidate=?', (run_id, side))
            db.execute("UPDATE task_run_items SET state='pending',reason=NULL,result=NULL,attempt=NULL "
                       'WHERE run_id=? AND seq=0 AND candidate=?', (run_id, side))
            columns[side] = candidate
        elif not run['planned']:
            # Stop may have arrived before page planning. Plan it once, for the side just requested.
            if side == len(columns):
                columns.append(candidate)
            else:
                columns[side] = candidate
            if len(columns) == 2:
                plan['comparison_initial_side'] = side
        elif side == 1:
            added = db.execute("""INSERT INTO task_run_items(run_id,seq,candidate,path,kind,page,source_revision)
                SELECT run_id,seq,1,path,kind,page,source_revision FROM task_run_items WHERE run_id=? AND seq=0 AND candidate=0""",
                               (run_id,)).rowcount
            if added != 1:
                return False
            columns.append(candidate)
        else:
            return False
        if run['state'] in ('stopped', 'paused'):
            db.execute("UPDATE task_run_items SET state='failed',reason=? "
                       "WHERE run_id=? AND candidate<>? AND state='pending'",
                       (run['reason'] or 'You stopped this reading.', run_id, side))
        db.execute('DELETE FROM task_send_asks WHERE run_id=?', (run_id,))
        db.execute("UPDATE task_runs SET plan=?,state='queued',reason=NULL,finished_at=NULL WHERE id=?",
                   (json.dumps(plan), run_id))
        return True


def save_comparison_page(run_id, fingerprint, prepared):
    """Hold the checked raster between the two sides of this comparison."""
    raster, mime, (width, height) = prepared
    with _db() as db:
        db.execute("""INSERT OR REPLACE INTO task_comparison_page
            SELECT id,?,?,?,?,? FROM task_runs WHERE id=? AND state IN ('preparing','running')""",
                   (fingerprint, raster, mime, width, height, run_id))


def comparison_page(run_id):
    with _db() as db:
        row = db.execute('SELECT * FROM task_comparison_page WHERE run_id=?', (run_id,)).fetchone()
        if row is not None:
            return row['fingerprint'], (row['raster'], row['mime'], (row['width'], row['height']))


def sweep_comparison_pages():
    """A freshly opened vault has no current comparison views. Leave their history alone."""
    with database() as db:
        db.execute('BEGIN IMMEDIATE')
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_comparison_page'").fetchone():
            db.execute('DELETE FROM task_comparison_page')


def drop_comparison_page(run_id):
    with _db() as db:
        db.execute('DELETE FROM task_comparison_page WHERE run_id=?', (run_id,))


def _question_ended(db, run_id):
    return db.execute("SELECT 1 FROM task_send_asks WHERE run_id=? AND state='ended'", (run_id,)).fetchone() is not None


def prepared_send(run_id, rows, left_out):
    """Publish the question and its run state together. A spent page retains its provider IDs."""
    with _db() as db:
        db.execute('BEGIN IMMEDIATE')
        if _question_ended(db, run_id):
            return
        before = {(row['seq'], row['candidate']): dict(row)
                  for row in db.execute('SELECT * FROM task_send_items WHERE run_id=? AND sent=1 AND page_scope IS NOT NULL', (run_id,))}
        drop_send(run_id, db)
        db.execute('INSERT INTO task_send_asks VALUES(?,?,?,?,?,?)', (run_id, '', '', 'prepared', json.dumps(left_out), _now()))
        # A re-preparation can add unspent pages, but cannot rewrite a spent slot.
        fresh = {(row['seq'], row['candidate']): row for row in rows}
        for row in (fresh | before).values():
            db.execute("""INSERT INTO task_send_items
                (run_id,seq,candidate,path,kind,source,model,fingerprint,content_digest,page_scope,sent,image_id,job_id,submission_rejected)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                       (run_id, row['seq'], row['candidate'], row['path'], row['kind'], row['source'], row['model'],
                        row['fingerprint'], row.get('content_digest'), row.get('page_scope'),
                        row.get('sent', 0),
                        row.get('image_id'), row.get('job_id'), row.get('submission_rejected', 0)))
        set_state(run_id, 'asking', db=db)


def revoke_page_grant(run_id):
    """Invalidate the grant while preserving which pages may already have left."""
    with _db() as db:
        db.execute("UPDATE task_send_asks SET state='revoked',nonce='' WHERE run_id=?", (run_id,))


def retried_page(run, rows):
    """Whether an upload may repeat an earlier attempt at this page.

    A rejected retry cannot settle an older unconfirmed submission.
    """
    wanted = {(row['path'], json.loads(row['page_scope'])['page'], row['source'], row['model']) for row in rows}
    models = {(row['source'], row['model']) for row in rows}
    if any((ref['source'], ref['id']) in models for ref in run['plan'].get('comparison_uncertain', ())):
        return True
    with _db() as db:
        history = db.execute("""SELECT slot.path,item.page,slot.source,slot.model,item.state,slot.job_id
            FROM task_send_items slot JOIN task_runs history ON history.id=slot.run_id
            JOIN task_run_items item USING(run_id,seq,candidate)
            WHERE history.task_id=? AND json_extract(history.plan,'$.vault_id')=?
              AND slot.page_scope IS NOT NULL AND slot.sent=1 AND slot.submission_rejected=0
            ORDER BY history.rowid DESC""",
                             (run['task_id'], run['plan']['vault_id']))
        for row in history:
            key = (row['path'], row['page'], row['source'], row['model'])
            if key in wanted:
                if row['state'] not in ('done', 'skipped', 'incomplete') and row['job_id'] != '':
                    return True
                wanted.remove(key)
                if not wanted:
                    break
    return False


def ask_send(run_id, nonce, binding):
    """The question goes to main. A new one replaces one that was never answered."""
    with _db() as db:
        db.execute("UPDATE task_send_asks SET nonce=?,binding=?,state='asked' WHERE run_id=? AND state IN ('prepared','asked')", (nonce, binding, run_id))


def send_rows(run_id):
    with _db() as db:
        return [dict(row) for row in db.execute('SELECT * FROM task_send_items WHERE run_id=? ORDER BY seq,candidate', (run_id,))]


def sample_sent(sample_id, path, page, source, model):
    """Whether the sample run sent this page to this model: a later send of it is a second send."""
    with _db() as db:
        rows = db.execute("""SELECT page_scope FROM task_send_items
            WHERE run_id=? AND sent=1 AND path=? AND source=? AND model=? AND page_scope IS NOT NULL""",
                          (sample_id, path, source, model)).fetchall()
    return any(json.loads(row['page_scope']).get('page') == page for row in rows)


def send_left_out(run_id):
    with _db() as db:
        row = db.execute('SELECT left_out FROM task_send_asks WHERE run_id=?', (run_id,)).fetchone()
    return [] if row is None else json.loads(row['left_out'])


def drop_send(run_id, db=None):
    if db is None:
        with _db() as opened:
            return drop_send(run_id, opened)
    db.execute('DELETE FROM task_send_asks WHERE run_id=?', (run_id,))
    db.execute('DELETE FROM task_send_items WHERE run_id=?', (run_id,))


def drop_unsent(run_id, db):
    db.execute('DELETE FROM task_send_items WHERE run_id=? AND sent=0', (run_id,))


def _pause_spent_page(db, run_id, reason, *, collect=False):
    # An unfinished spent slot can be collected by job ID or marked uncertain on Resume.
    # Cancelled jobs have an empty ID and are no longer recoverable.
    known = db.execute("""SELECT MAX(job_id IS NOT NULL) FROM task_send_items
        JOIN task_run_items USING(run_id,seq,candidate)
        WHERE run_id=? AND task_run_items.state='pending' AND sent=1 AND page_scope IS NOT NULL
        AND (job_id IS NULL OR job_id<>'')""", (run_id,)).fetchone()[0]
    if known is None:
        return False
    if known and collect:
        db.execute("UPDATE task_send_asks SET state='collecting' WHERE run_id=?", (run_id,))
        set_state(run_id, 'queued', 'Getting the reading for a page already sent.', db=db)
        return True
    detail = ('A page sent earlier is still recorded, and Resume tries again.' if known else
              'A page may already have been sent. Resume checks the run without resending that page.')
    set_state(run_id, 'paused', reason + ' ' + detail, db=db)
    return True


def recover_spent_question(run_id, reason):
    """An older ledger may have stopped a question despite a spent, unfinished send."""
    with _db() as db:
        db.execute('BEGIN IMMEDIATE')
        stopped = db.execute("""SELECT 1 FROM task_runs JOIN task_send_asks ON task_runs.id=task_send_asks.run_id
            WHERE task_runs.id=? AND task_runs.state='stopped' AND task_send_asks.state='ended'""", (run_id,)).fetchone()
        return stopped is not None and _pause_spent_page(db, run_id, reason)


def end_question(run_id, reason=None, *, comparison=False, collect=False):
    """Close and settle together. The worker may not have created its ask row yet."""
    with _db() as db:
        db.execute("""INSERT INTO task_send_asks VALUES(?,?,?,'ended','[]',?)
            ON CONFLICT(run_id) DO UPDATE SET state='ended',nonce='',binding=''""", (run_id, '', '', _now()))
        drop_unsent(run_id, db)
        if reason is None:  # The person paused a waiting or queued run.
            set_state(run_id, 'paused', db=db)
        elif _pause_spent_page(db, run_id, reason, collect=collect):
            return
        elif comparison:
            for row in db.execute("SELECT * FROM task_run_items WHERE run_id=? AND state='pending'", (run_id,)).fetchall():
                finish_item(row, 'failed', reason, db=db)
            set_state(run_id, 'finished', reason, db=db)
        else:
            begun = db.execute("SELECT 1 FROM task_run_items WHERE run_id=? AND state<>'pending'", (run_id,)).fetchone()
            set_state(run_id, 'paused' if begun else 'stopped', reason, db=db)


def asks_with(run_id, nonce):
    """Whether this digest answers the question currently open for this run."""
    with _db() as db:
        return db.execute("SELECT 1 FROM task_send_asks WHERE run_id=? AND state='asked' AND nonce=? AND nonce<>''",
                          (run_id, nonce)).fetchone() is not None


def grant_send(run_id, nonce, binding):
    """The person said yes to exactly this. One answer: a second, or one for anything else, is False."""
    with _db() as db:
        return db.execute("UPDATE task_send_asks SET state='granted' WHERE run_id=? AND state='asked' AND nonce=? AND binding=?",
                          (run_id, nonce, binding)).rowcount == 1


def send_state(run_id):
    with _db() as db:
        row = db.execute('SELECT state FROM task_send_asks WHERE run_id=?', (run_id,)).fetchone()
    return None if row is None else row['state']


def set_send_state(run_id, was, now):
    with _db() as db:
        return db.execute('UPDATE task_send_asks SET state=? WHERE run_id=? AND state=?', (now, run_id, was)).rowcount == 1


def send_fingerprint(row):
    with _db() as db:
        found = db.execute('SELECT fingerprint FROM task_send_items WHERE run_id=? AND seq=? AND candidate=?',
                           (row['run_id'], row['seq'], row['candidate'])).fetchone()
    return None if found is None else found['fingerprint']


def send_content_digest(row):
    """The digest of what the question counted for this item, or None: a picture is its fingerprint."""
    with _db() as db:
        found = db.execute('SELECT content_digest FROM task_send_items WHERE run_id=? AND seq=? AND candidate=?',
                           (row['run_id'], row['seq'], row['candidate'])).fetchone()
    return None if found is None else found['content_digest']


def claim_send(row, kind, source, model, fingerprint):
    """This item's one place in a live confirmation, taken before it leaves. It answers False for
    anything the person did not allow, and for a second try at the same item."""
    with _db() as db:
        db.execute('BEGIN IMMEDIATE')
        live = db.execute("SELECT 1 FROM task_send_asks WHERE run_id=? AND state='live'", (row['run_id'],)).fetchone()
        return live is not None and db.execute(
            'UPDATE task_send_items SET sent=1 WHERE run_id=? AND seq=? AND candidate=? AND sent=0 AND page_scope IS NULL AND path=? AND kind=? AND source=? AND model=? AND fingerprint=?',
            (row['run_id'], row['seq'], row['candidate'], row['path'], kind, source, model, fingerprint)).rowcount == 1


_PAGE_SLOT = 'run_id=? AND seq=? AND candidate=? AND path=? AND source=? AND model=? AND page_scope=?'


def _page_slot(row, ref, scope):
    return row['run_id'], row['seq'], row['candidate'], row['path'], ref.source, ref.id, scope


def page_scope(row):
    with _db() as db:
        slot = db.execute('SELECT page_scope FROM task_send_items WHERE run_id=? AND seq=? AND candidate=?',
                          (row['run_id'], row['seq'], row['candidate'])).fetchone()
        return None if slot is None else slot['page_scope']


def page_send(row, ref, scope, *, state='live'):
    with _db() as db:
        return db.execute(f"""SELECT sent,image_id,job_id,submission_rejected FROM task_send_items WHERE {_PAGE_SLOT}
            AND (? <> 'collecting' OR (sent=1 AND job_id<>''))
            AND EXISTS (SELECT 1 FROM task_send_asks WHERE run_id=? AND state=?)""",
                          (*_page_slot(row, ref, scope), state, row['run_id'], state)).fetchone()


def advance_page_send(row, ref, scope, step, *, image_id=None, job_id=None):
    """Spend once, submit once, then attach the returned ID to that exact slot."""
    changes = {
        'upload': ('sent=1', (), 'sent=0', ()),
        'submit': ('image_id=?', (image_id,), 'sent=1 AND image_id IS NULL AND submission_rejected=0', ()),
        'reject': ('submission_rejected=1', (), 'sent=1 AND job_id IS NULL', ()),
        'bind': ('job_id=?', (job_id,), 'sent=1 AND image_id=? AND job_id IS NULL AND submission_rejected=0', (image_id,)),
        'cancel': ("job_id=''", (), 'sent=1 AND image_id=? AND job_id=?', (image_id, job_id)),
    }
    setting, values, required, current = changes[step]
    # A job ID already returned can still be bound after Stop closes uploads.
    states = {
        'bind': ('live', 'stopping'),
        'reject': ('live', 'stopping'),
        'cancel': ('cancelling', 'cancelling'),
    }.get(step, ('live', 'live'))
    with _db() as db:
        return db.execute(f"""UPDATE task_send_items SET {setting} WHERE {_PAGE_SLOT} AND {required}
            AND EXISTS (SELECT 1 FROM task_send_asks WHERE run_id=? AND state IN (?,?))""",
                          (*values, *_page_slot(row, ref, scope), *current, row['run_id'], *states)).rowcount == 1


def sent(run_id):
    with _db() as db:
        return db.execute('SELECT COUNT(*) AS n FROM task_send_items WHERE run_id=? AND sent=1', (run_id,)).fetchone()['n']


def pending(run_id, *, known_jobs=False):
    with _db() as db:
        return [dict(row) for row in db.execute("""SELECT * FROM task_run_items AS item
            WHERE run_id=? AND state='pending' AND (NOT ? OR EXISTS (
                SELECT 1 FROM task_send_items AS slot WHERE slot.run_id=item.run_id
                AND slot.seq=item.seq AND slot.candidate=item.candidate
                AND slot.sent=1 AND slot.page_scope IS NOT NULL AND slot.job_id<>''))
            ORDER BY seq,candidate""", (run_id, known_jobs))]


def finish_item(row, state, reason=None, result=None, *, db=None):
    with (_db() if db is None else nullcontext(db)) as connection:
        connection.execute(f"UPDATE task_run_items SET state=?,reason=?,result=?,attempt=CASE WHEN ? = 'pending' THEN NULL ELSE {NEXT_ATTEMPT} END WHERE run_id=? AND seq=? AND candidate=?",
                           (state, reason, None if result is None else json.dumps(result), state, row['run_id'], row['seq'], row['candidate']))


def counts(run_id):
    with _db() as db:
        found = {row['state']: row['n'] for row in db.execute(
            'SELECT state,count(*) n FROM task_run_items WHERE run_id=? GROUP BY state', (run_id,))}
    return {state: found.get(state, 0) for state in ITEM_STATES}


def _reason_filter(reasons):
    """SQL for a list of reasons, any of which may be None for a row that has none."""
    given = [reason for reason in reasons if reason is not None]
    parts = ([f"reason IN ({','.join('?' for _ in given)})"] if given else []) + (['reason IS NULL'] if None in reasons else [])
    return f" AND ({' OR '.join(parts)})", given


def _with_page(row):
    found = dict(row)
    if found.get('page') is None:
        found.pop('page', None)
    return found


def failures(run_id, limit, offset, reasons=None):
    """A page of a run's failed items, with their kind. `reasons`, when given, keeps only rows with one of them."""
    where, values = _reason_filter(reasons) if reasons is not None else ('', [])
    with _db() as db:
        return [_with_page(row) for row in db.execute(
            f"SELECT path,kind,reason,page FROM task_run_items WHERE run_id=? AND state='failed'{where} ORDER BY seq,candidate LIMIT ? OFFSET ?",
            (run_id, *values, limit, offset))]


def failure_reasons(run_id):
    """Each reason a run's failed items gave, with how many gave it, most first."""
    with _db() as db:
        return [dict(row) for row in db.execute(
            "SELECT reason,count(*) AS count FROM task_run_items WHERE run_id=? AND state='failed' GROUP BY reason ORDER BY count DESC, reason",
            (run_id,))]


_VAULT_ID = "json_extract(plan, '$.vault_id')"
_OF_VAULT = f"{_VAULT_ID}=?"
# The ledger is stored per vault. Plans written before they recorded a vault belong to the index that holds them.
_IN_VAULT_HISTORY = f"({_OF_VAULT} OR {_VAULT_ID} IS NULL)"


# Each item's or PDF page's latest attempt in a task's runs at one instruction version: done, skipped or failed,
# by the order attempts were made (`attempt`), not by which run is newer: an older run resumed later decides.
# A pending row is no attempt.
def _latest_attempts(page='i.page'):
    return f"""WITH attempts AS (
    SELECT i.path, i.kind, i.reason, i.state, {page} AS page, {_VAULT_ID} IS NULL AS legacy,
           ROW_NUMBER() OVER (PARTITION BY i.path, {page} ORDER BY i.attempt DESC, r.rowid DESC) AS n
    FROM task_run_items i JOIN task_runs r ON r.id = i.run_id
    WHERE r.task_id=? AND r.mode='run' AND json_extract(r.plan, '$.label')=? AND {_IN_VAULT_HISTORY}
      AND i.state IN ('done','skipped','failed'))
  """
_LATEST_FAILED = "SELECT path, kind, reason, page FROM attempts WHERE n=1 AND state='failed'"
_LATEST_IN_HISTORY = _latest_attempts() + _LATEST_FAILED


class ReceiptLedgerChanged(Exception):
    """The ledger was replaced while a receipt was trying to open it."""


@contextmanager
def receipt_snapshot():
    """One read-only connection to compare SQLite's change marker around the receipt walks."""
    path = index_root() / CATALOGUE

    def identity():
        try:
            found = path.stat()
            return (found.st_dev, found.st_ino) if stat.S_ISREG(found.st_mode) else None
        except FileNotFoundError:
            return None

    before_file = identity()
    if before_file is None:
        yield None, lambda: identity() is None
        return

    try:
        con = sqlite3.connect(f'{path.as_uri()}?mode=ro', uri=True, timeout=30)
    except sqlite3.OperationalError:
        if identity() == before_file:
            raise
        raise ReceiptLedgerChanged from None

    con.row_factory = sqlite3.Row
    try:
        def data_version():
            return con.execute('PRAGMA data_version').fetchone()[0]

        before_version = data_version()
        yield con, lambda: data_version() == before_version and identity() == before_file
    finally:
        con.close()


def _has_active_run(con, vault_id):
    return con.execute(f'SELECT 1 FROM task_runs WHERE state IN (?,?,?) AND {_IN_VAULT_HISTORY} LIMIT 1',
                       (*ACTIVE, vault_id)).fetchone() is not None


@contextmanager
def review_count_snapshot(vault_id):
    """A Review total is provisional during a run, including one that started and ended during the walk."""
    with ExitStack() as stack:
        try:
            con, ledger_unchanged = stack.enter_context(receipt_snapshot())
            has_runs = con is not None and con.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_runs'").fetchone() is not None
            active = has_runs and _has_active_run(con, vault_id)
        except (ReceiptLedgerChanged, sqlite3.Error, OSError):
            active = True

        def current():
            try:
                return not active and ledger_unchanged()
            except (sqlite3.Error, OSError):
                return False

        yield current


def receipt_reads(vault_id, tasks, con):
    """Latest run, sample existence and outstanding failures per task, in one read transaction.
    Missing task tables read as empty. A ledger from before attempts were numbered has no outstanding failures
    to read until a run opens it the usual way. Include this vault's recorded and legacy runs."""
    receipts = {task_id: {'latest': None, 'sampled': False, 'outstanding': set()} for task_id in tasks}
    if con is None:
        return receipts, False
    try:
        con.execute('BEGIN')
        tables = {row['name'] for row in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if not {'task_runs', 'task_run_items', 'task_send_items'} <= tables:
            return receipts, False
        columns = {column['name'] for column in con.execute('PRAGMA table_info(task_run_items)')}
        history = _LATEST_IN_HISTORY if 'page' in columns else _latest_attempts('NULL') + _LATEST_FAILED
        for task_id, label in tasks.items():
            receipt = receipts[task_id]
            row = con.execute(f"SELECT * FROM task_runs WHERE task_id=? AND mode='run' AND {_IN_VAULT_HISTORY} ORDER BY rowid DESC LIMIT 1", (task_id, vault_id)).fetchone()
            if row is not None:
                found = {item['state']: item['n'] for item in con.execute('SELECT state,count(*) n FROM task_run_items WHERE run_id=? GROUP BY state', (row['id'],))}
                receipt['latest'] = _run(row) | {'counts': {state: found.get(state, 0) for state in ITEM_STATES},
                                                 'sent': con.execute('SELECT COUNT(*) AS n FROM task_send_items WHERE run_id=? AND sent=1', (row['id'],)).fetchone()['n']}
                if 'attempt' in columns:
                    receipt['outstanding'] = {item['path'] for item in con.execute(history, (task_id, label, vault_id))}
            receipt['sampled'] = con.execute(f"SELECT 1 FROM task_runs WHERE task_id=? AND mode='sample' AND {_IN_VAULT_HISTORY} LIMIT 1", (task_id, vault_id)).fetchone() is not None
        return receipts, _has_active_run(con, vault_id)
    finally:
        con.rollback()


def outstanding_failures(vault_id, task_id, label, limit, offset, reasons=None):
    """A page of a task's outstanding failures: items whose latest attempt at this instruction version failed."""
    where, values = _reason_filter(reasons) if reasons is not None else ('', [])
    with _db() as db:
        return [_with_page(row) for row in db.execute(f'{_LATEST_IN_HISTORY}{where} ORDER BY path,page LIMIT ? OFFSET ?', (task_id, label, vault_id, *values, limit, offset))]


def outstanding_reasons(vault_id, task_id, label):
    with _db() as db:
        return [dict(row) for row in db.execute(
            f'SELECT reason, count(*) AS count FROM ({_LATEST_IN_HISTORY}) GROUP BY reason ORDER BY count DESC, reason', (task_id, label, vault_id))]


def outstanding_among(vault_id, task_id, label, paths, legacy_paths):
    """Which of these paths have an outstanding failure that can be retried in this vault."""
    query = _latest_attempts() + f"""SELECT path, legacy FROM attempts WHERE n=1 AND state='failed'
      AND path IN ({','.join('?' for _ in paths)})"""
    with _db() as db:
        return {row['path'] for row in db.execute(query, (task_id, label, vault_id, *paths))
                if not row['legacy'] or row['path'] in legacy_paths}


def failed_among(run_id, paths):
    """Which of these paths failed in this run."""
    with _db() as db:
        return {row['path'] for row in db.execute(
            f"SELECT DISTINCT path FROM task_run_items WHERE run_id=? AND state='failed' AND path IN ({','.join('?' for _ in paths)})",
            (run_id, *paths))}


def item_page(run_id, limit, offset):
    with _db() as db:
        return [_with_page(row) for row in db.execute(
            'SELECT path,state,reason,page FROM task_run_items WHERE run_id=? ORDER BY seq,candidate LIMIT ? OFFSET ?', (run_id, limit, offset))]


def pending_folders(run_id):
    """Waiting items by the folder they are in: the first part of their path."""
    with _db() as db:
        return {row['folder']: row['n'] for row in db.execute(
            "SELECT substr(path,1,instr(path,'/')-1) AS folder,count(*) n FROM task_run_items WHERE run_id=? AND state='pending' GROUP BY folder",
            (run_id,))}


def done_paths(run_id, limit):
    """The distinct items this run made a result for, at most `limit` of them."""
    with _db() as db:
        return [row['path'] for row in db.execute(
            "SELECT DISTINCT path FROM task_run_items WHERE run_id=? AND state='done' ORDER BY path LIMIT ?", (run_id, limit))]


def items(run_id):
    with _db() as db:
        rows = db.execute('SELECT seq,candidate,path,kind,state,reason,result,page FROM task_run_items WHERE run_id=? ORDER BY seq,candidate', (run_id,)).fetchall()
    return [_with_page(row) | {'result': json.loads(row['result']) if row['result'] else None} for row in rows]


def completed_sample(vault_id, task_id, path, page, fingerprint, request_key, candidate, sample_id=None):
    """A locally cached reading for these source bytes and this exact recognition request."""
    with _db() as db:
        row = db.execute("""SELECT item.result FROM task_runs sample
            JOIN task_run_items item ON item.run_id=sample.id
            WHERE sample.task_id=? AND json_extract(sample.plan, '$.vault_id')=?
                AND sample.mode='sample' AND sample.state IN ('finished','paused','stopped')
                AND (? IS NULL OR sample.id=?) AND item.path=? AND item.page IS ? AND item.state='done'
                AND json_extract(item.result, '$.recognitionState')='complete'
                AND json_extract(item.result, '$.recognition.source_revision')=?
                AND (json_extract(item.result, '$.recognition_request')=? OR (
                    ? IS NOT NULL AND json_extract(item.result, '$.recognition_request') IS NULL
                    AND json_extract(sample.plan, '$.candidates[' || item.candidate || '].model.source')=?
                    AND json_extract(sample.plan, '$.candidates[' || item.candidate || '].model.id')=?
                    AND json_extract(sample.plan, '$.candidates[' || item.candidate || '].instruction')=?))
            ORDER BY sample.rowid DESC, item.candidate LIMIT 1""",
            (task_id, vault_id, sample_id, sample_id, path, page, fingerprint, request_key, sample_id,
             candidate['model']['source'], candidate['model']['id'], candidate['instruction'])).fetchone()
    return json.loads(row['result']) if row else None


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
