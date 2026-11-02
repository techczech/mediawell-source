"""The runner: a task's scope worked through item by item, in one job under JobManager.

`TaskRuns` holds the verbs the app calls in the engine; `run_job` is the worker's side. A run has
no cap on its size: its plan is rows in the ledger, not a list held anywhere. The worker makes the
plan, since listing a large vault must not hold up a request, and a run keeps its plan for life.

Generic over kinds of work. A kind of work (`WORK`) says whether an item is already done, whether
what the model returned is usable, and where it goes. `RecordWork` writes into the record, through
the record's own verbs: a proposal, or with review off an entry, and never a person's block. Work
whose result goes elsewhere, such as embedding items into the one 768-dimension space, registers
itself in `WORK` with an output in `task_store.OUTPUTS`, and the loop here does not change.

Finished means written. An item is marked done after the record is saved, so a crash in between
repeats no result: the next attempt finds it in the record and asks no model. A sample goes through
the same loop and stops short of the work's delivery: its results stay in the ledger, and nothing
reaches the record.
"""
from contextlib import contextmanager
from dataclasses import dataclass
import os

from .desktop_config import DesktopError
from .task_input import item_content
from .task_models import ItemFailed, ModelRef, ModelRefused, ModelRequest, ModelUnavailable, call_model, model_issue
from . import task_ledger as ledger
from .task_scope import coverage, listed, new_items, pick_sample, readable, resolve, scope_digest, time_range
from .task_store import OUTPUTS, TaskError, TaskStore, clean_candidate, clean_scope
from .vault_index import VaultNotOpen, indexes
from .vault_record import ConflictError, ContainmentError, CorruptRecord, FutureSchema, Original, RecordError, RecordStore, UnsupportedKind

IDLE_AFTER_SECONDS = 300
MAX_CANDIDATES = 4
PAGE = 200
GONE = "This file is no longer in the vault's folders."
NOT_READ = 'MultiWell does not read this kind of file.'
CHANGED = 'This file has changed since its record was made. Nothing was written.'
RECORD_BUSY = 'The record of this item kept changing, so nothing was written. Run the task again for it.'
REVOKED = "Access to this vault's folders changed, so this run stopped."
TASK_CHANGED = 'The task changed after this run was planned.'


class _Revoked(Exception):
    """The job was told to stop: nothing more is written, whatever the model just returned."""


@dataclass(frozen=True)
class Place:
    """Where a vault's files are, as main re-checked them just now."""
    vault_id: str
    record: dict                # path, device, inode
    folders: tuple              # id, path, device, inode
    epoch: int = 0              # main's count of access changes, when it looked


def place_from(value):
    return Place(value['vault_id'], value['record'], tuple(value['folders']), value.get('epoch', 0))


# The newest access change main has announced, per vault. A place older than that was looked up
# before the change and is refused. It lasts as long as this engine: a stale call dies with it.
_fences = {}


def stop_worker(manager, vault_id):
    """Ends this vault's job, if it has one. Returns only when the worker's whole process group
    has gone, and raises otherwise, so a release is never reported early."""
    if manager.busy() and manager.job().get('task_vault_id') == vault_id:
        manager.stop()


def revoke(manager, vault_id, epoch):
    """A folder or the record folder of this vault changed: no task starts from what main knew
    before, and any running on it stops."""
    _fences[vault_id] = max(epoch, _fences.get(vault_id, 0))
    stop_worker(manager, vault_id)


def _same(store, expected, folder=None):
    device, inode = store.identity_of(folder)
    if (str(device), str(inode)) != (expected['device'], expected['inode']):
        raise DesktopError('A vault folder changed. Open the vault again.')


@contextmanager
def vault_store(place):
    """The vault's record store, proven to be the folders main checked, and its index in scope."""
    try:
        store = RecordStore.for_vault(place.record['path'], {folder['id']: folder['path'] for folder in place.folders})
    except (OSError, RecordError):
        raise DesktopError('The record folder or a vault folder is not available.') from None
    try:
        _same(store, place.record)
        for folder in place.folders:
            _same(store, folder, folder['id'])
        with indexes.using(place.vault_id):
            yield store
    finally:
        store.close()


@dataclass(frozen=True)
class Job:
    """One item for one candidate."""
    store: RecordStore
    identity: object
    candidate: dict
    review: bool
    task_id: str
    last_check: object = None   # raises if this job has been told to stop; run at the last moment of a write

    @property
    def field(self):
        return self.candidate['output']['field']

    @property
    def version(self):
        return self.candidate['label']


class RecordWork:
    """Text from a model, into the item's record."""

    def already_done(self, job):
        record = job.store.load(job.identity.path)
        if record is None:
            return False
        if record.meta['fingerprint'] != job.identity.fingerprint:
            raise ItemFailed(CHANGED)
        return record.knows(job.field, job.version, job.identity.fingerprint) or record.rejected_for(job.task_id)

    def accept(self, outcome):
        if outcome.result.truncated:
            raise ItemFailed("The model's answer was cut off, so it was not kept.")
        if not isinstance(outcome.result.text, str) or not outcome.result.text.strip():
            raise ItemFailed('The model returned nothing for this item.')

    def deliver(self, job, outcome):
        for _ in range(3):
            record = job.store.load(job.identity.path) or job.store.create(job.identity)
            if record.meta['fingerprint'] != job.identity.fingerprint:
                raise ItemFailed(CHANGED)
            marks = dict(model=outcome.info.name, provider=outcome.info.provider, instruction_version=job.version,
                         input_digest=job.identity.fingerprint)
            if job.review:
                changed = record.propose(job.field, outcome.result.text, confidence=outcome.result.confidence, task=job.task_id, **marks) is not None
            else:
                changed = record.add_machine_revision(job.field, outcome.result.text, **marks)
            if not changed:
                return
            try:
                job.store.save(record, job.last_check)
                return
            except ConflictError:   # the person saved this item meanwhile: their change stays
                continue
        raise ItemFailed(RECORD_BUSY)


WORK = {'record': RecordWork()}


def _reason(error):
    """What a failure says. Only text written for the person passes through."""
    if isinstance(error, (ItemFailed, DesktopError)):
        return str(error)
    if isinstance(error, FileNotFoundError):
        return GONE
    if isinstance(error, UnsupportedKind):
        return NOT_READ
    if isinstance(error, ContainmentError):
        return 'This file cannot be read safely, so it was left alone.'
    if isinstance(error, (CorruptRecord, FutureSchema)):
        return "This item's record cannot be read, so it was left as it is."
    if isinstance(error, RecordError):
        return "This item's record could not be written."
    return 'This item could not be done. Check the file and try again.'


def _do_item(store, run, row, revoked):
    """One item. Returns what the ledger should say; an exception is a failure of this item, except
    the two that stop the run."""
    candidate = run['plan']['candidates'][row['candidate']]
    if not readable(row['path']):
        raise ItemFailed(NOT_READ)
    if row['path'].split('/')[0] not in store.folders:
        raise ItemFailed(GONE)
    identity = store.identify(row['path'])
    work = WORK[OUTPUTS[candidate['output']['kind']]]
    def still_ours():
        if revoked():
            raise _Revoked
    job = Job(store, identity, candidate, run['plan']['review'], run['task_id'], still_ours)
    sample = run['mode'] == 'sample'
    if not sample and work.already_done(job):
        return 'skipped', None

    suffix = os.path.splitext(identity.path)[1].lower()
    request = ModelRequest(candidate['instruction'], candidate['output']['kind'], identity.kind, suffix,
                           lambda: item_content(store, identity))
    ref = ModelRef(**candidate['model'])
    outcome = call_model(ref, request, vault_id=run['plan']['vault_id'])
    still_ours()
    work.accept(outcome)
    ledger.measure(ref.key, identity.kind, outcome.seconds)
    if sample:
        return 'done', {'text': outcome.result.text, 'confidence': outcome.result.confidence, 'seconds': outcome.seconds,
                        'model': outcome.info.name, 'provider': outcome.info.provider}
    work.deliver(job, outcome)
    return 'done', None


def _planned_entries(store, run):
    plan = run['plan']
    if plan.get('paths') is not None:
        return resolve(store, {'type': 'selection', 'paths': plan['paths']}) if plan['paths'] else []
    if run['mode'] != 'sample':
        return resolve(store, plan['scope'])
    for earlier in reversed(ledger.runs(run['task_id'], mode='sample')):
        if earlier['id'] != run['id'] and earlier['planned'] and earlier['plan']['scope_digest'] == plan['scope_digest']:
            first = [row for row in ledger.items(earlier['id']) if row['candidate'] == 0]
            return [Original(row['path'], row['kind'], 0, 0) for row in first]  # the same five, so tries compare
    return pick_sample(resolve(store, plan['scope']))


def run_items(store, run_id, cancelled, update, revoked=lambda: False):
    run = ledger.run(run_id)
    if run is None or run['state'] not in ('starting', *ledger.RESUMABLE):
        return
    if not run['planned']:
        entries = _planned_entries(store, run)
        ledger.plan_items(run_id, entries, len(run['plan']['candidates']), run['task_id'] if run['plan'].get('paths') is not None else None)
    run = ledger.run(run_id)
    ledger.set_state(run_id, 'running')
    tally = ledger.counts(run_id)
    total, finished = sum(tally.values()), tally['done'] + tally['skipped'] + tally['failed']
    for row in ledger.pending(run_id):
        if cancelled():
            ledger.set_state(run_id, 'paused')
            update(state='idle', phase='', completed=finished, queued=total)  # the run says it is paused, not the job
            return
        update(state='processing', phase='task', completed=finished, queued=total)
        try:
            state, result = _do_item(store, run, row, revoked)
            ledger.finish_item(row, state, result=result)
        except _Revoked:
            ledger.set_state(run_id, 'paused', REVOKED)
            update(state='idle', phase='', completed=finished, queued=total)
            return
        except ModelRefused as error:
            ledger.set_state(run_id, 'refused', str(error))
            update(state='idle', phase='', completed=finished, queued=total)
            return
        except ModelUnavailable as error:
            ledger.set_state(run_id, 'waiting', str(error))
            update(state='idle', phase='', completed=finished, queued=total)
            return
        except Exception as error:  # noqa: BLE001 - one item must never stop the rest
            ledger.finish_item(row, 'failed', _reason(error))
        finished += 1
    if run['mode'] != 'sample':
        indexes.replace_record_items(run['plan']['vault_id'], store)
    ledger.set_state(run_id, 'finished')
    update(state='idle', phase='', completed=finished, queued=total)


def run_job(request, cancelled, update, revoked=lambda: False):
    """The worker's side, under the job leases. Its catalogue stays the engine's; only this
    vault's index and record are written."""
    place = place_from(request['place'])
    indexes.open(place.vault_id)
    with vault_store(place) as store:
        run_items(store, request['run_id'], cancelled, update, revoked)


class TaskRuns:
    """The verbs for one vault, for the length of one call. Nothing here runs a model."""

    def __init__(self, place, store, manager):
        self.place, self.store, self.manager, self.tasks = place, store, manager, TaskStore(store)

    # -- the job
    def _holds(self, run_id):
        return self.manager.busy() and self.manager.job().get('task_run_id') == run_id

    def _settled(self, run):
        """A run that says it is going, with no job behind it, was interrupted."""
        if run['state'] in ledger.ACTIVE and not self._holds(run['id']):
            ledger.set_state(run['id'], 'paused', 'Work was interrupted. Run the task to carry on.')
            return ledger.run(run['id'])
        return run

    def _task_of(self, run):
        return next((task for task in self.tasks.list() if task['id'] == run['task_id']), None)

    def _matches(self, run, task):
        """Whether the task still is what this run planned: everything the plan captured. A run
        on new files keeps its own items; they are part of why it exists, not of the task."""
        if task is None:
            return False
        fresh = self._plan(task, [])
        same = all(run['plan'].get(key) == fresh[key] for key in ('vault_id', 'label', 'review', 'scope', 'scope_digest'))
        return same and (run['mode'] == 'sample' or run['plan']['candidates'] == [self._current(task)])

    def _launch(self, run_id):
        """The one way a run is admitted, new or resumed, by a person or a schedule. A run that no
        longer matches its task ends here, so nothing is written to an old plan."""
        run = ledger.run(run_id)
        if not self._matches(run, self._task_of(run)):
            ledger.set_state(run_id, 'stopped', TASK_CHANGED)
            return
        try:
            for candidate in run['plan']['candidates']:
                issue = model_issue(ModelRef(**candidate['model']), self.place.vault_id)
                if issue:
                    ledger.set_state(run_id, 'waiting', issue)
                    return
        except ModelRefused as error:
            ledger.set_state(run_id, 'refused', str(error))
            return
        if self.manager.busy():
            ledger.set_state(run_id, 'queued', 'Another task is running. This one starts next.')
            return
        ledger.set_state(run_id, 'starting')
        place = self.place
        try:
            self.manager.start('task', {'run_id': run_id, 'place': dict(
                vault_id=place.vault_id, record=place.record, folders=list(place.folders), epoch=place.epoch)})
        except DesktopError as error:
            ledger.set_state(run_id, 'queued', str(error))

    def _plan(self, task, candidates, paths=None, trigger='person'):
        return {'vault_id': self.place.vault_id, 'label': task['label'], 'review': task['review'], 'scope': task['scope'],
                'scope_digest': scope_digest(task['scope']), 'paths': paths, 'candidates': candidates, 'trigger': trigger}

    def _current(self, task):
        return {'model': task['model'], 'instruction': task['instruction'], 'output': task['output'], 'label': task['label']}

    def _new_run(self, task, paths=None, trigger='person'):
        run_id = ledger.new_run(task['id'], 'run', self._plan(task, [self._current(task)], paths, trigger), 'queued')
        self._launch(run_id)
        return run_id

    # -- verbs
    def list(self):
        latest = {}
        for run in ledger.runs(mode='run'):
            latest[run['task_id']] = run
        return [task | {'lastRun': self._view(latest[task['id']]) if task['id'] in latest else None} for task in self.tasks.list()]

    def get(self, taskId):
        return self.tasks.get(taskId)

    def create(self, spec):
        task = self.tasks.create(spec)
        if task['schedule'] == 'arrival':
            self._baseline(task)
        return task

    def edit(self, taskId, changes):
        task = self.tasks.edit(taskId, changes)
        if task['schedule'] == 'arrival' and ledger.seen(task['id']) is None:
            self._baseline(task)
        return task

    def run(self, taskId):
        """Run now, whatever the saved schedule. Carries on from where a stopped-short run got to,
        if the task is still what it planned; otherwise it gives way to a new run."""
        task = self.tasks.get(taskId)
        for run in ledger.runs(task['id'], mode='run'):
            run = self._settled(run)
            if run['state'] in ledger.ACTIVE:
                return self._view(run)
            if run['state'] in ledger.RESUMABLE:
                ledger.set_trigger(run['id'], 'person')
                self._launch(run['id'])
                if ledger.run(run['id'])['state'] != 'stopped':
                    return self.status(run['id'])
        return self.status(self._new_run(task))

    def reask(self, taskId, path):
        """The person asks this task about an item whose result they rejected. Editing the
        instruction does not do this. The next run asks."""
        task = self.tasks.get(taskId)
        record = self.store.load(path) if isinstance(path, str) else None
        if record is None or not record.reask(task['id']):
            raise TaskError('This task has no rejected result for this item.')
        self.store.save(record)
        return {'taskId': task['id'], 'path': path}

    def sample(self, taskId, candidates=None):
        """Try the task on the sample, with its own model and instruction or with up to four
        others. Tries are kept in the ledger. Nothing reaches the record."""
        task = self.tasks.get(taskId)
        if candidates is None:
            columns = [self._current(task)]
        elif isinstance(candidates, list) and 1 <= len(candidates) <= MAX_CANDIDATES:
            columns = [clean_candidate(entry) | {'output': task['output'], 'label': task['label']} for entry in candidates]
        else:
            raise TaskError('Try one to four candidates.')
        run_id = ledger.new_run(task['id'], 'sample', self._plan(task, columns), 'queued')
        self._launch(run_id)
        return self.status(run_id)

    def _run_of(self, run_id):
        run = ledger.run(run_id)
        if run is None:
            raise TaskError('This run no longer exists.')
        return self._settled(run)

    def _view(self, run):
        tally = ledger.counts(run['id'])
        return {'runId': run['id'], 'taskId': run['task_id'], 'mode': run['mode'], 'state': run['state'], 'reason': run['reason'],
                'review': run['plan']['review'], 'total': sum(tally.values()), 'done': tally['done'], 'skipped': tally['skipped'],
                'failed': tally['failed'], 'remaining': tally['pending'], 'createdAt': run['created_at'], 'finishedAt': run['finished_at']}

    def status(self, runId):
        return self._view(self._run_of(runId))

    def pause(self, runId):
        """The run stops after the item it is on, and Run carries on from there."""
        run = self._run_of(runId)
        if self._holds(run['id']):
            self.manager.pause()
        elif run['state'] in ('queued', 'waiting'):
            ledger.set_state(run['id'], 'paused')
        return self.status(runId)

    def stop(self, runId):
        """The run ends. Results made so far are kept."""
        run = self._run_of(runId)
        if self._holds(run['id']):
            self.manager.stop()
        if run['state'] in (*ledger.ACTIVE, *ledger.RESUMABLE):
            ledger.set_state(run['id'], 'stopped')
        return self.status(runId)

    def failures(self, runId, offset=0):
        self._run_of(runId)
        if type(offset) is not int or offset < 0:
            raise TaskError('Choose a page of the list.')
        return {'failures': ledger.failures(runId, PAGE, offset)}

    def sampleResults(self, runId):
        run = self._run_of(runId)
        if run['mode'] != 'sample':
            raise TaskError('This run is not a sample.')
        return {**self._view(run), 'candidates': run['plan']['candidates'], 'items': ledger.items(runId)}

    def coverage(self):
        return coverage(self.store)

    def timeRange(self, taskId, scope=None, model=None):
        """The time this task would take on this Mac, from what was measured here."""
        task = self.tasks.get(taskId)
        chosen = task['scope'] if scope is None else clean_scope(scope)
        counts = {}
        for entry in resolve(self.store, chosen):
            counts[entry.kind] = counts.get(entry.kind, 0) + 1
        ref = ModelRef(**(task['model'] if model is None else model))
        return time_range(counts, ledger.measures(ref.key))

    def _baseline(self, task):
        ledger.mark_seen(task['id'], [entry.path for entry in listed(self.store)], baseline=True)

    def _due(self, task, idle_seconds, ran):
        """(start it?, the items, for a run on new files). Now and When idle run an instruction
        version once; a new version runs again."""
        if task['schedule'] in ('now', 'idle'):
            wanted = task['schedule'] == 'now' or idle_seconds >= IDLE_AFTER_SECONDS
            return wanted and task['label'] not in ran, None
        if task['schedule'] != 'arrival':
            return False, None
        seen = ledger.seen(task['id'])
        if seen is None:        # the ledger went with the index: start counting from here
            self._baseline(task)
            return False, None
        scope = {entry.path for entry in resolve(self.store, task['scope'])}
        new, moved = new_items(self.store, seen, scope)
        ledger.mark_seen(task['id'], [entry.path for entry in moved])
        return bool(new), [entry.path for entry in new]

    def _schedule_allows(self, run, idle_seconds):
        """A run a schedule started waits on that schedule; one a person asked for does not."""
        if run['plan'].get('trigger') != 'schedule':
            return True
        task = self._task_of(run)
        if task is not None and task['schedule'] == 'manual':
            ledger.set_state(run['id'], 'stopped', TASK_CHANGED)
            return False
        return task is None or task['schedule'] != 'idle' or idle_seconds >= IDLE_AFTER_SECONDS

    def tick(self, idleSeconds):
        """Starts at most one piece of due work. Waiting runs go first; a task a person paused
        stays paused."""
        if type(idleSeconds) not in (int, float) or idleSeconds < 0:
            raise TaskError('Idle time is not a number.')
        if self.manager.busy():
            return {'started': None}
        for run in ledger.runs(states=[*ledger.ACTIVE]):
            self._settled(run)
        for run in ledger.runs(states=['queued', 'waiting']):
            if not self._schedule_allows(run, idleSeconds):
                continue
            self._launch(run['id'])
            if ledger.run(run['id'])['state'] == 'starting':
                return {'started': run['id']}
        held = {run['task_id'] for run in ledger.runs(states=[*ledger.ACTIVE, *ledger.RESUMABLE])}
        ran, refused = set(), set()
        for run in ledger.runs(mode='run'):
            (refused if run['state'] == 'refused' else ran).add(run['plan']['label'])
        for task in self.tasks.list():
            if task['id'] in held or task['label'] in refused:
                continue
            due, paths = self._due(task, idleSeconds, ran)
            if due:
                run_id = self._new_run(task, paths, 'schedule')
                return {'started': run_id if ledger.run(run_id)['state'] == 'starting' else None}
        return {'started': None}


VERBS = {'list': (), 'get': ('taskId',), 'create': ('spec',), 'edit': ('taskId', 'changes'), 'run': ('taskId',),
         'sample': ('taskId', 'candidates'), 'status': ('runId',), 'pause': ('runId',), 'stop': ('runId',),
         'failures': ('runId', 'offset'), 'sampleResults': ('runId',), 'coverage': (), 'reask': ('taskId', 'path'),
         'timeRange': ('taskId', 'scope', 'model'), 'tick': ('idleSeconds',)}


def handle(manager, place, verb, args):
    """One verb from main. The vault must be open; a task never reaches beyond this vault's place."""
    if verb not in VERBS or not set(args) <= set(VERBS[verb]):
        raise TaskError('This is not something a task can do.')
    if place.epoch < _fences.get(place.vault_id, 0):
        raise TaskError("This vault's folders changed. Try again.")
    try:
        with vault_store(place) as store:
            return getattr(TaskRuns(place, store, manager), verb)(**args)
    except VaultNotOpen as error:
        raise TaskError(str(error)) from None
    except ConflictError:
        raise TaskError('Your tasks changed on disk. Try again.') from None
    except (CorruptRecord, FutureSchema):
        raise TaskError('Your saved tasks could not be read. MultiWell has not changed them.') from None
    except (OSError, RecordError):
        raise TaskError('The record folder could not be used. Check that its disk is connected.') from None
