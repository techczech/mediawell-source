"""Durable fixed-source processing receipts; JobManager remains the only scheduler."""
import hashlib
import json
import secrets
import os
import stat
from .storage import database
from .desktop_config import DesktopError, config


def runtime_binding():
    # Native main rotates this private capability for every actual engine start.
    # Only its digest is persisted; neither capability nor binding reaches DTOs.
    return hashlib.sha256(os.environ.get('SESSION_SEARCH_TOKEN', '').encode()).hexdigest()


def migrate(db):
    db.execute("CREATE TABLE IF NOT EXISTS selected_task_operations (operation_id TEXT PRIMARY KEY, snapshot TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, outcome TEXT NOT NULL)")
    db.execute("INSERT OR IGNORE INTO metadata VALUES('selected_task_schema','1')")


def load(operation_id):
    if not isinstance(operation_id, str) or len(operation_id) != 32 or any(c not in '0123456789abcdef' for c in operation_id):
        raise DesktopError('Choose an issued task operation.')
    with database() as db:
        row = db.execute('SELECT * FROM selected_task_operations WHERE operation_id=?', (operation_id,)).fetchone()
    if row is None:
        raise DesktopError('Choose an issued task operation.')
    return dict(row)


_PLAN_CHANGED = "Task plan changed. Review the selection and destination again."


def _receipt_object(raw):
    try:
        value = json.loads(raw)
    except (TypeError, ValueError, RecursionError):
        value = None
    if not isinstance(value, dict):
        raise DesktopError(_PLAN_CHANGED)
    return value


def _receipt_snapshot(raw):
    from .desktop_models import CATALOGUE, PACKAGE_GROUPS

    snapshot = _receipt_object(raw)
    sources = snapshot.get('sources')
    roles = snapshot.get('roles')
    destinations = snapshot.get('destinations')
    models = snapshot.get('models', {})
    if (not isinstance(sources, list) or any(
            not isinstance(source, dict) or not isinstance(source.get('id'), str)
            for source in sources)
            or not isinstance(roles, list) or any(
                not isinstance(role, str) or role not in CATALOGUE or role not in PACKAGE_GROUPS
                for role in roles)
            or not isinstance(destinations, dict)
            or not isinstance(models, dict)):
        raise DesktopError(_PLAN_CHANGED)
    for role in roles:
        destination = destinations.get(role)
        if (not isinstance(destination, dict) or not isinstance(destination.get('provider'), str)
                or (role in models and not isinstance(models[role], dict))):
            raise DesktopError(_PLAN_CHANGED)
    return snapshot


def _receipt_outcome(raw):
    outcome = _receipt_object(raw)
    for field in ('completedIds', 'failedIds'):
        ids = outcome.get(field, [])
        if not isinstance(ids, list) or any(not isinstance(ident, str) for ident in ids):
            raise DesktopError(_PLAN_CHANGED)
    return outcome


def capture(ids):
    from .media_sources import source_matches
    from .source_bindings import binding_for
    from .inference_routes import route_for
    from .desktop_models import CATALOGUE
    if not isinstance(ids, list) or not 1 <= len(ids) <= 512 or any(not isinstance(x, str) or not x or len(x)>100 for x in ids) or len(set(ids)) != len(ids):
        raise DesktopError('Choose between one and 512 distinct catalogue sources.')
    sources = []
    roles = ['embedding']
    with database() as db:
        for ident in ids:
            row = db.execute('SELECT * FROM recordings WHERE id=?', (ident,)).fetchone()
            if row is None or not source_matches(row['path'], row['sha256'], recording_id=ident):
                raise DesktopError('A selected source is missing or changed. Review the selection again.')
            binding = binding_for(ident)
            identity = None
            if binding is None:
                info=os.stat(row['path'],follow_symlinks=False)
                if not stat.S_ISREG(info.st_mode): raise DesktopError('Source changed.')
                identity=[info.st_dev,info.st_ino,info.st_size,info.st_mtime_ns,info.st_ctime_ns]
            sources.append(dict(id=ident, sha256=row['sha256'], path=row['path'], binding=binding, identity=identity))
            if row['has_audio'] and 'transcription' not in roles:
                roles.append('transcription')
    from .embedding_space import index_status
    with database() as db:
        index = index_status(db)
    current = config()
    routes = {role: route_for(current, role, transfer=True) for role in roles}
    # Hash the full effective private identity, never publish credentials or bindings.
    authority = dict(routes=routes, models={role: CATALOGUE[role] for role in roles})
    return json.loads(json.dumps(dict(runtime=runtime_binding(), models={role:{k:CATALOGUE[role][k] for k in ('repo','revision','size_bytes')} for role in roles}, sources=sources, roles=roles, index={'expected':index['expected'], 'epoch':index['epoch']}, authority=hashlib.sha256(json.dumps(authority,sort_keys=True).encode()).hexdigest(),
                destinations={r:{k:v for k,v in route.items() if k!='token'} for r,route in routes.items()})))


def plan(ids):
    from .desktop_config import inference_settings
    with inference_settings():
        snapshot = capture(ids)
    ident = secrets.token_hex(16)
    with database() as db:
        db.execute('INSERT INTO selected_task_operations VALUES(?,?,?,0,?)', (ident,json.dumps(snapshot,sort_keys=True),'reviewed','{}'))
    return status(ident)


def validate(operation_id):
    row = load(operation_id)
    snapshot = _receipt_snapshot(row['snapshot'])
    _receipt_outcome(row['outcome'])
    if capture([s['id'] for s in snapshot['sources']]) != snapshot:
        raise DesktopError(_PLAN_CHANGED)
    return snapshot


def record_attempt(receipt):
    """Admit exactly the reviewed row, even if readiness took a long time."""
    validate(receipt['operation_id'])
    with database() as db:
        changed = db.execute("""
            UPDATE selected_task_operations SET state='running', attempts=attempts+1
            WHERE operation_id=:operation_id AND state=:state AND attempts=:attempts
              AND snapshot=:snapshot AND outcome=:outcome AND attempts<3
              AND state NOT IN ('running', 'complete', 'cancelled')
        """, receipt)
        if changed.rowcount != 1:
            raise DesktopError(_PLAN_CHANGED)
    return receipt['attempts'] + 1


def pause_attempt(operation_id, attempt):
    """Leave later attempts, terminal states and the worker's latest outcome alone."""
    try:
        row = load(operation_id)
        if row['state'] != 'running' or row['attempts'] != attempt:
            return
        _receipt_snapshot(row['snapshot'])
        _receipt_outcome(row['outcome'])
    except DesktopError:
        # A stopped worker can have a damaged receipt. Preserve it for inspection.
        return
    with database() as db:
        db.execute("""UPDATE selected_task_operations SET state='paused'
                      WHERE operation_id=:operation_id AND attempts=:attempts AND state='running'
                        AND snapshot=:snapshot AND outcome=:outcome""", row)


def transition(operation_id, state, **outcome):
    with database() as db:
        db.execute('UPDATE selected_task_operations SET state=?,outcome=? WHERE operation_id=?',
                   (state,json.dumps(outcome),operation_id))


def reconcile(operation_id, *, publish_state=None, expected=None, failed_ids=None):
    """Prove pinned canonical output and optionally publish at one DB boundary.

    Expensive source hashing stays before the writer lock. BEGIN IMMEDIATE fences
    reindex/output/receipt writers from the epoch check through receipt commit.
    This linearises database proof/publication, not filesystem or response freshness.
    No helper opening another connection runs while this transaction holds a lock.
    """
    from .embedding_space import PENDING_PREDICATE, require_compatible
    snapshot = validate(operation_id)
    with database() as db:
        db.execute('BEGIN IMMEDIATE')
        row = dict(db.execute('SELECT * FROM selected_task_operations WHERE operation_id=?', (operation_id,)).fetchone())
        require_compatible(db, snapshot=snapshot['index'])
        previous = _receipt_outcome(row['outcome'])
        completed = []
        for source in snapshot['sources']:
            found = db.execute(f"SELECT id FROM recordings WHERE id=? AND sha256=? AND NOT ({PENDING_PREDICATE}) AND EXISTS (SELECT 1 FROM passages WHERE recording_id=recordings.id AND (text_vector IS NOT NULL OR frame_vector IS NOT NULL))", (source['id'], source['sha256'])).fetchone()
            if found is not None:
                completed.append(source['id'])
        ids = [s['id'] for s in snapshot['sources']]
        failed = [ident for ident in ids if ident not in completed and ident in (previous.get('failedIds', []) if failed_ids is None else failed_ids)]
        proof = dict(completedIds=completed, failedIds=failed, completed=len(completed), queued=len(ids), failures=len(failed))
        if publish_state is not None and row == expected:
            state = publish_state
            if state == 'finished':
                state = 'complete' if len(completed) == len(ids) else 'failed'
            elif state == 'complete' and len(completed) != len(ids):
                state = 'failed'
            outcome = json.dumps(proof)
            db.execute('UPDATE selected_task_operations SET state=?,outcome=? WHERE operation_id=?',
                       (state, outcome, operation_id))
            expected.update(state=state, outcome=outcome)
    return proof


def requirements(snapshot):
    from .desktop_models import CATALOGUE, model_state, PACKAGE_GROUPS
    return {role: dict(model=snapshot.get('models', {}).get(role, {k:CATALOGUE[role][k] for k in ('repo','revision','size_bytes')}),
                       packages=list(PACKAGE_GROUPS[role][1]),
                       readiness=model_state(role) if snapshot['destinations'][role]['provider']=='local' else {'status':'verify-connection'}) for role in snapshot['roles']}


def status(operation_id):
    row=load(operation_id)
    snapshot = _receipt_snapshot(row['snapshot'])
    outcome = _receipt_outcome(row['outcome'])
    current_runtime = snapshot.get('runtime') == runtime_binding()
    if current_runtime and row['state'] == 'reviewed':
        validate(operation_id)
    if current_runtime and row['state'] in {'complete','paused','failed','cancelled'}:
        reconcile(operation_id, publish_state=row['state'], expected=row)
        row = load(operation_id)
        outcome = _receipt_outcome(row['outcome'])
    return dict(operationId=operation_id,state=(row['state'] if current_runtime or row['state'] in {'complete','cancelled'} else 'paused'),catalogueIds=[s['id'] for s in snapshot['sources']],
                attempts=row['attempts'],requirements=requirements(snapshot),destinations=snapshot['destinations'],outcome=outcome,
                unavailable=['ocr','documents'],estimatedBytes=None)


def action(manager, operation_id, action):
    from .desktop_config import inference_settings
    with manager.lock:
        manager.require_open()
        row=load(operation_id)
        if action in {'pause','cancel'}:
            # Stop this task's own worker before reading its receipt: a damaged
            # receipt refuses the state change but never keeps the work running.
            active = manager.busy() and manager.job().get('task_operation_id') == operation_id
            if active:
                manager.stop() if action=='cancel' else manager.pause()
            _receipt_snapshot(row['snapshot'])
            _receipt_outcome(row['outcome'])
            if action=='cancel': transition(operation_id,'cancelled',**_receipt_outcome(load(operation_id)['outcome']))
            elif not active and row['state']=='running': pause_attempt(operation_id, row['attempts'])
            return status(operation_id)
        snapshot = _receipt_snapshot(row['snapshot'])
        _receipt_outcome(row['outcome'])
        if action=='status':
            manager.reap()
            if snapshot.get('runtime') == runtime_binding() and row['state']=='running' and not (manager.busy() and manager.job().get('task_operation_id')==operation_id):
                pause_attempt(operation_id, row['attempts'])
            return status(operation_id)
        active = manager.busy() and manager.job().get('task_operation_id') == operation_id
        if action not in {'start','resume'}:
            raise DesktopError('Choose a recognised task action.')
        if snapshot.get('runtime') != runtime_binding():
            raise DesktopError('The engine restarted. Review the same sources and destination again.')
        if row['state'] in {'complete','cancelled'} or (row['state']=='running' and active):
            return status(operation_id)
        if row['state']=='running':
            pause_attempt(operation_id, row['attempts'])
            return status(operation_id)  # interrupted admission needs explicit resume
        if action=='start' and row['attempts']:
            return status(operation_id)  # lost start reply cannot launch another worker
        if row['attempts']>=3:
            raise DesktopError('Retry limit reached. Review a new task plan.')
        if manager.busy():
            raise DesktopError('Wait for the current job before starting this task.')
        with inference_settings():
            snapshot=validate(operation_id)
            manager.start('process', snapshot['roles'], receipt=row)
        return status(operation_id)
