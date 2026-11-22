"""The runner: a task's scope worked through item by item, in one job under JobManager.

`TaskRuns` holds the verbs the app calls in the engine; `run_job` is the worker's side. A run has
no cap on its size: its plan is rows in the ledger, not a list held anywhere. The worker makes the
plan, since listing a large vault must not hold up a request, and a run keeps its plan for life.

Generic over kinds of work. A kind of work (`WORK`) says whether an item is already done, whether
what the model returned is usable, and where it goes. `RecordWork` writes into the record, through
the record's own verbs: a proposal, or with review off an entry, and never a person's block. Work
whose result goes elsewhere registers itself in `WORK` with an output in `task_store.OUTPUTS`. So
`EmbedWork` puts every kind of item into the one 768-dimension space (task_embedding): it has `embed`,
since an item can take many calls to its model, and can be stopped between them.

Finished means written. An item is marked done after the record is saved, so a crash in between
repeats no result: the next attempt finds it in the record and asks no model. A sample goes through
the same loop and stops short of the work's delivery: its results stay in the ledger, and nothing
reaches the record.

A run that uses an external model is confirmed first, by main's native question, never by the
window. `askRun` or `askSample` starts a job that reads the exact items, since a large vault must
not hold the control lock: a release or a revoke ends that job like any other. `askStatus` then gives
main what will leave, with a one-use nonce that goes no further than main, and `grantSend` is the
answer. The confirmation covers one launch of one run, so a run that stops short asks again for
what is left, and a schedule can never give one.
"""
from collections import Counter
from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import secrets
import sys
import threading
import time

from .desktop_config import DesktopError
from .exact_text import record_says
from .index_places import held as held_places
from .task_embedding import REBUILD_COST, EmbedWork, coverage as search_coverage, plan as search_plan, blocked as search_blocked, readiness as search_readiness, same_original, still_reachable, still_said, task_spec as search_task
from .embedding_space import ask_rebuild, makes_vectors, places_status, rebuild_places
from .task_input import DEFAULT_FRAME_SECONDS, check_size, item_parts
from .task_models import (CANNOT_READ, LEAVES, NOT_CONFIRMED, ItemFailed, ModelRef, ModelRefused, ModelRequest, ModelUnavailable, NeedsConfirmation, call_model,
                          can_read, check_picture, item_words, model_info, model_issue, model_leaves, offers, vault_access)
from . import task_ledger as ledger
from . import task_sources  # noqa: F401 - registers LM Studio and the external services
from .task_scope import coverage, listed, new_items, pick_sample, readable, resolve, scope_digest, time_range
from .task_store import OUTPUTS, TaskError, TaskStore, clean_candidate, clean_scope
from .organisation_store import Organisation
from .vault_index import SearchGuard, VaultNotOpen, indexes
from .vault_record import KIND_EXTENSIONS, MAX_TAG_CHARS, ConflictError, ContainmentError, CorruptRecord, FutureSchema, IndexRow, Original, RecordError, RecordStore, UnsupportedKind, check_rel, kind_for

IDLE_AFTER_SECONDS = 300
MAX_CANDIDATES = 4
PAGE = 200
RECEIPT_UNREADABLE = 'MultiWell could not read what this task left.'
GONE = "This file is no longer in the vault's folders."
NOT_READ = 'MultiWell does not read this kind of file.'
CHANGED = 'This file has changed since its record was made. Nothing was written.'
RECORD_BUSY = 'The record of this item kept changing, so nothing was written. Run the task again for it.'
REVOKED = "Access to this vault's folders changed, so this run stopped."
REBUILD_CHANGED = "This vault's search index changed since you were asked. Nothing was rebuilt."
TASK_CHANGED = 'The task changed after this run was planned.'
SEND_CHANGED = 'What this run would send changed. Run it again to see what will leave.'
ITEM_CHANGED = 'This file changed after you confirmed sending it, so it was not sent.'
TEXT_CHANGED = 'The text of this file came out differently from the text you confirmed, so it was not sent.'
BUSY = 'Another task is running. Run this one when it has finished.'
PREPARE_LATE = 'Finding out what this run would send took too long, so nothing was sent.'
PREPARE_SECONDS = 1800
MAX_RETRY = 512      # the most failed items one retry names
MAX_REASONS = 16     # the most reasons one page of failures is filtered by
RETRY_NOT_THIS_RUN = "This is not a run of this task in this vault, so nothing was retried."
RETRY_CHOOSE = 'Choose between 1 and 512 different failed items to retry. Nothing was retried.'
RETRY_NOT_FAILED = 'Only items that failed in this run can be retried. Nothing was retried.'
RETRY_BUSY = 'This task is already running or waiting to run. Retry when it has finished.'
RETRY_NOT_OUTSTANDING = 'Only items whose latest attempt by this task failed can be retried. Nothing was retried.'
RUN_NOT_THIS = "This is not a run of this task in this vault, so nothing was resumed."
RUN_GONE = 'This run no longer exists.'
RUN_NOT_RESUMABLE = 'This run has ended, so it cannot be resumed. Run the task to start again.'
INTERRUPTED = 'Work was interrupted. Run the task to carry on.'
SEND_CANCELLED = 'Cancelled. Nothing was sent.'
CHANGES_CHECKED = 200      # records a run summary fingerprints again; beyond that, changed proposals are not checked
SUMMARY_BYTES = 256 * 1024 * 1024   # what one run summary may read of originals in all; past it, changes are not checked
SUMMARY_SECONDS = 10.0              # and for how long
MAX_OFFSET = 2 ** 63 - 1            # SQLite's largest integer: a page past it is refused before the query
UNKNOWN_FAILURE = 'This item could not be done, for a reason MultiWell does not recognise. Run the task again for it.'
FAILURE_CATEGORIES = (  # in order: the first class an error is an instance of gives its sentence
    (MemoryError, 'This Mac ran out of memory on this item. Close other apps, then run the task again for it.'),
    (TimeoutError, 'This item took too long, so it was stopped. Run the task again for it.'),
    (PermissionError, 'MultiWell was not allowed to read this file.'),
    (OSError, 'This file could not be read. Check that it opens on this Mac.'),
    ((ValueError, TypeError), 'The model could not take this item. The file may be damaged, or in a form the model does not read.'),
    (RuntimeError, 'The model stopped with an error on this item. Run the task again for it.'),
)

# Conservative JSON-byte budgets (ASCII escaping is larger than the UTF-8 wire).
# Leave headroom beneath the bridge's 4 MiB hard ceiling, including page metadata.
RECORD_PAGE_BYTES = 512 * 1024
REVIEW_CANDIDATE_BYTES = 480 * 1024
RECORD_SCAN_PAGE = 128
# What Files reads of one record (itemRecord) and of a page of tiles (recordStates).
OUTSIDE = "This item is not in this vault's folders."
RECORD_UNREADABLE = "This item's record could not be read. MultiWell has not changed it."
MAX_ITEM_PATH = 4096
MAX_STATES = 120
ITEM_TEXT = 2000
ITEM_FIELDS = 64
ITEM_TAGS = 200
FINGERPRINT_LIMIT = 512 * 1024 * 1024    # the most of one original read to compare it with its record
HASH_CHUNK = 1024 * 1024
# Record reads: they take the record folder and the stored folder ids, and reach an original only in a folder that is here.
# Saved organisation is kept in the record folder, so it goes the same way: a gallery stays readable, and can be
# changed, while one of the vault's folders is away (organisation_store.py).
ORGANISE_VERBS = frozenset({'organisations', 'saveOrganisation', 'removeOrganisation', 'setCategories'})
ITEM_RECORD_VERBS = frozenset({'itemRecord', 'recordStates'})
RECORD_VERBS = ITEM_RECORD_VERBS | ORGANISE_VERBS
REVIEW_TOO_LARGE = ('This candidate or its accepted comparison is too large to review here. '
                    'Reject it without accepting, or shorten it in the canonical record and refresh. '
                    'Nothing was truncated or accepted.')


def _json_bytes(value):
    return len(json.dumps(value).encode('utf-8'))


def _entries(record):
    """A record's accepted model entries, by field; none for an item without a record."""
    return ((record.meta.get('machine') or {}).get('entries') or {}) if record else {}


def _review_item(record, path, proposal):
    # Only current accepted text for this candidate's field. No history or unrelated fields.
    active = record.machine_entry(proposal['field'])
    entries = {proposal['field']: {'active': {key: value for key, value in active['active'].items()
                                           if key in ('text', 'model', 'provider')}}} if active else {}
    return {'path': path, 'fingerprint': record.meta['fingerprint'], 'revision': record._base,
            'proposals': [{key: value for key, value in proposal.items() if key in
                           ('id', 'field', 'text', 'edited_text', 'model', 'provider', 'instruction_version', 'generated_at', 'task')}],
            'entries': entries, **_person_notes(record)}


NOTES_SHOWN = 2000


def _person_notes(record):
    # The person's own note, read only, beside the machine fields it must stay distinct from.
    notes = record.notes if isinstance(record.notes, str) else ''
    shown = {'notes': notes[:NOTES_SHOWN]}
    if len(notes) > NOTES_SHOWN:
        shown['notesLimited'] = True
    return shown



class _Revoked(Exception):
    """The job was told to stop: nothing more is written, whatever the model just returned."""


class _Paused(Exception):
    """Pause, between two batches of a long item. What is stored stays, and the item carries on from there."""


@dataclass(frozen=True)
class Place:
    """Where a vault's files are, as main re-checked them just now."""
    vault_id: str
    record: dict | None         # path, device, inode; absent only for kept item reads
    folders: tuple              # id, path, device, inode
    epoch: int = 0              # main's count of access changes, when it looked
    members: tuple = ()         # record reads only: the ids of every folder stored in the vault, away or not


def place_from(value):
    return Place(value['vault_id'], value['record'], tuple(value['folders']), value.get('epoch', 0))


# The newest access change main has announced, per vault. A place older than that was looked up
# before the change and is refused. It lasts as long as this engine: a stale call dies with it.
_fences = {}


class _NotChecked(Exception):
    """An original that cannot be compared within the limits: it is not said to be changed or unchanged."""


def _clock():
    """The run summary's clock: monotonic time, one place to read it."""
    return time.monotonic()


def _bounded_fingerprint(store, path, limit, deadline=None):
    """SHA-256 of an original read on the descriptor it was opened by, and the bytes read. More than `limit` bytes, a
    file that changes while it is read, or a `deadline` (on `_clock`) passed between chunks or after the last read, is
    _NotChecked. OSError and RecordError are the original's absence. Without a deadline, time does not limit it."""
    late = (lambda: False) if deadline is None else (lambda: _clock() > deadline)
    with store.opened(path) as (fd, seen):
        if seen.st_size > limit:
            raise _NotChecked
        digest, total = hashlib.sha256(), 0
        while chunk := os.read(fd, min(HASH_CHUNK, limit - total + 1)):
            total += len(chunk)
            if total > limit or late():
                raise _NotChecked
            digest.update(chunk)
        if late():
            raise _NotChecked
        after = os.fstat(fd)
        if total != seen.st_size or (after.st_size, after.st_mtime_ns) != (seen.st_size, seen.st_mtime_ns):
            raise _NotChecked
    return digest.hexdigest(), total


# Comparisons of a run's originals being made now, by vault, run and the folders they were asked with. A second summary
# of the same run waits for the first comparison and shares it, so overlapping polls do not each read the originals.
_summary_lock = threading.Lock()
_summary_flights = {}


def _coalesced(key, make):
    with _summary_lock:
        flight = _summary_flights.get(key)
        mine = flight is None
        if mine:
            flight = _summary_flights[key] = {'done': threading.Event(), 'value': None, 'error': None}
    if not mine:
        flight['done'].wait(SUMMARY_SECONDS * 6)
        if not flight['done'].is_set():
            raise TaskError('MultiWell is still reading this run. Try again.')
        if flight['error'] is not None:
            raise flight['error']
        return flight['value']
    try:
        flight['value'] = make()
        return flight['value']
    except BaseException as error:
        flight['error'] = error
        raise
    finally:
        with _summary_lock:
            _summary_flights.pop(key, None)
        flight['done'].set()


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


def _checked_store(place):
    """The vault's record store, proven to be the folders main checked. The caller closes it."""
    try:
        store = RecordStore.for_vault(place.record['path'], {folder['id']: folder['path'] for folder in place.folders},
                                      beside_folders=[folder['id'] for folder in place.folders if folder.get('placement') == 'beside'])
    except (OSError, RecordError):
        raise DesktopError('The record folder or a vault folder is not available.') from None
    try:
        _same(store, place.record)
        for folder in place.folders:
            _same(store, folder, folder['id'])
    except BaseException:
        store.close()
        raise
    return store


@contextmanager
def record_store(place):
    """For a record read: the record folder main checked, and the vault folders that are here now, possibly none.
    With none, the store holds the record folder alone, so no original can be reached through it."""
    if place.record is None:
        roots = {folder['id']: Path(folder['path']) for folder in place.folders}
        try:
            store = RecordStore.for_kept_reads(roots)
        except (OSError, RecordError):
            raise DesktopError('A kept folder is not available.') from None
        try:
            for folder in place.folders:
                _same(store, folder, folder['id'])
        except BaseException:
            store.close()
            raise
    elif place.folders:
        store = _checked_store(place)
    else:
        try:
            store = RecordStore(Path(place.record['path']).resolve(strict=True), None, False, {})
        except (OSError, RecordError):
            raise DesktopError('The record folder is not available.') from None
        try:
            _same(store, place.record)
        except BaseException:
            store.close()
            raise
    try:
        with indexes.using(place.vault_id):
            yield store
    finally:
        store.close()


@contextmanager
def vault_store(place):
    """The vault's record store, proven to be the folders main checked, and its index in scope."""
    store = _checked_store(place)
    try:
        with indexes.using(place.vault_id):
            yield store
    finally:
        store.close()


def find_places(places, query=None, picture=None, *, kinds=None, limit=8):
    """A search from main, across the places it re-checked just now. The folders named there are the grant: an item
    outside them is not found, and a vault whose place has been fenced since gives nothing. It holds no lock."""
    return _guarded(places, lambda store, hit, paths: still_reachable(store, hit, paths),
                    lambda guards: indexes.find(guards, query, picture, kinds=kinds, limit=limit))


def find_words(places, query, *, kinds=None, limit=8):
    """Exact words, with the same grant as `find_places`. Each vault's records are brought up to date first, and a
    result goes back only while what it was found in still stands (`_words_reachable`)."""
    return _guarded(places, _words_reachable, lambda guards: indexes.find_words(guards, query, kinds=kinds, limit=limit), prepare=indexes.sync_records)


def _words_reachable(store, hit, paths):
    """A catalogue's passage as `find` holds it. A place also while its transcript still says it. A record's text
    while its record says it about the original as it is now: a replaced original is not what the record describes."""
    source = hit['match']['source']
    try:
        if source == 'passage':
            return still_reachable(store, hit, paths)
        if source == 'place':
            return still_reachable(store, hit, paths) and still_said(store, hit)
        if not (hit['path'].split('/')[0] in store.folders and readable(hit['path'])):
            return False
        record = store.load(hit['path'])
        return record is not None and record_says(record, hit) and same_original(store, hit['path'], record.meta['fingerprint'])
    except (OSError, RecordError):
        return False


def _guarded(places, reachable, search, prepare=None):
    stores, away = {}, []
    guards = []
    try:
        for place in places:
            try:
                stores[place.vault_id] = store = _checked_store(place)
            except (DesktopError, RecordError, OSError):
                away.append({'vault_id': place.vault_id, 'searched': False, 'message': 'The folders of this vault are not available.'})
                continue
            records_current = prepare is None or prepare(place.vault_id, store)
            paths = tuple(folder['path'] for folder in place.folders)
            guards.append(SearchGuard(place.vault_id, tuple(folder['id'] for folder in place.folders),
                                      lambda hit, store=store, paths=paths: reachable(store, hit, paths),
                                      lambda place=place: place.epoch >= _fences.get(place.vault_id, 0),
                                      records_current=records_current))
        found = search(guards)
    finally:
        for store in stores.values():
            store.close()
    return found | {'vaults': found['vaults'] + away}


@dataclass(frozen=True)
class Job:
    """One item for one candidate."""
    store: RecordStore
    identity: object
    candidate: dict
    review: bool
    task_id: str
    last_check: object = None   # raises if this job has been told to stop; run at the last moment of a write
    halt: object = None         # the same, or a pause: for work that can stop part way through an item
    seen: tuple = ()            # the file's size and date, looked at before it was fingerprinted
    started: float = 0.0        # when this item was begun, for work that measures itself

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


WORK = {'record': RecordWork(), 'embedding': EmbedWork()}


class RunSend:
    """A run's confirmation, as the model check sees it. `needs` is the state that counts: granted
    to admit a run, live for a worker's item. `unchanged` raises if what was confirmed has moved."""

    def __init__(self, run_id, needs, row=None, unchanged=None, fingerprint=None):
        self.run_id, self.needs, self.row, self.unchanged, self.fingerprint = run_id, needs, row, unchanged, fingerprint

    def live(self):
        return ledger.send_state(self.run_id) == self.needs

    def counted(self, kind, digest):
        """Raises unless what is about to go is what the question counted for this item, by the digest of all of it. The
        same fingerprint is not enough: a conversion can give other text from the same original, with another tool or none,
        and a PDF's pages or a video's frames can come out differently. A picture goes as itself."""
        if ledger.send_fingerprint(self.row) not in (None, self.fingerprint):
            raise ItemFailed(ITEM_CHANGED)
        if kind != 'image' and ledger.send_content_digest(self.row) != digest:
            raise ItemFailed(TEXT_CHANGED)

    def claim(self, use):
        if self.row is None:
            raise ModelRefused(NOT_CONFIRMED)
        self.unchanged()
        # The bytes about to go were proved to be this fingerprint when they were read (task_input).
        if ledger.send_fingerprint(self.row) not in (None, self.fingerprint):
            raise ItemFailed(ITEM_CHANGED)
        if not ledger.claim_send(self.row, use.kind, use.ref.source, use.ref.id, self.fingerprint):
            raise ModelRefused(NOT_CONFIRMED)


def _plan_of(vault_id, task, candidates, paths=None, trigger='person'):
    return {'vault_id': vault_id, 'label': task['label'], 'review': task['review'], 'scope': task['scope'],
            'scope_digest': scope_digest(task['scope']), 'paths': paths, 'candidates': candidates, 'trigger': trigger}


def _current(task):
    return {'model': task['model'], 'instruction': task['instruction'], 'output': task['output'], 'label': task['label']}


def plan_matches(run, task):
    """Whether the task still is what this run planned: everything the plan captured. A run on new
    files keeps its own items; they are part of why it exists, not of the task."""
    if task is None or run['plan'].get('vault_id') is None:
        return False
    fresh = _plan_of(run['plan']['vault_id'], task, [])
    same = all(run['plan'].get(key) == fresh[key] for key in ('vault_id', 'label', 'review', 'scope', 'scope_digest'))
    return same and (run['mode'] == 'sample' or run['plan']['candidates'] == [_current(task)])


def _in_scope(store, scope, path):
    """Only a tag scope can lose an item without the task changing."""
    if scope['type'] != 'tag':
        return True
    record = store.load(path)
    if record is None:
        return False
    row = record.row('')
    return scope['tag'] in row.tags or scope['tag'] in row.machine_tags


def _still_confirmed(store, run, row):
    """Between a person's yes and this item leaving, the task or its scope may have moved on."""
    def check():
        try:
            task = next((entry for entry in TaskStore(store).list() if entry['id'] == run['task_id']), None)
            same = plan_matches(run, task) and _in_scope(store, run['plan']['scope'], row['path'])
        except (OSError, RecordError):
            same = False
        if not same:
            raise ModelRefused(SEND_CHANGED)
    return check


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
    # Anything else was not written for the person, so its message stays out of what is shown: it
    # can carry a path or a piece of the item. The kind of error picks one fixed sentence, and only
    # its class name is logged.
    print(f'task item failed: {type(error).__name__}', file=sys.stderr)
    return next((text for kind, text in FAILURE_CATEGORIES if isinstance(error, kind)), UNKNOWN_FAILURE)


def _frames_of(candidate):
    return candidate['output'].get('frame_seconds', DEFAULT_FRAME_SECONDS)


def _do_item(store, run, row, revoked, cancelled=lambda: False):
    """One item. Returns what the ledger should say; an exception is a failure of this item, except
    the ones that stop the run."""
    candidate = run['plan']['candidates'][row['candidate']]
    if not readable(row['path']):
        raise ItemFailed(NOT_READ)
    if row['path'].split('/')[0] not in store.folders:
        raise ItemFailed(GONE)
    if model_leaves(ModelRef(**candidate['model'])):
        check_size(kind_for(row['path'].rsplit('/', 1)[-1]), row['path'], store.size_of(row['path']))
    started = time.monotonic()
    seen = store.seen(row['path'])
    speech = candidate['model'] == {'source': 'multiwell', 'id': 'transcription'}
    before = store.file_key(row['path']) if speech else None
    identity = store.identify(row['path'])
    work = WORK[OUTPUTS[candidate['output']['kind']]]
    def still_ours():
        if revoked():
            raise _Revoked
        if speech and before != store.file_key(row['path']):
            raise ItemFailed('This recording changed during transcription. Nothing was written.')

    def between():
        still_ours()
        if cancelled():
            raise _Paused
    job = Job(store, identity, candidate, run['plan']['review'], run['task_id'], still_ours, between, seen, started)
    sample = run['mode'] == 'sample'
    if not sample and work.already_done(job):
        return 'skipped', None

    suffix = os.path.splitext(identity.path)[1].lower()
    ref = ModelRef(**candidate['model'])
    send = RunSend(run['id'], 'live', row, _still_confirmed(store, run, row), identity.fingerprint)
    leaves = model_leaves(ref)
    if hasattr(work, 'embed'):
        return _embedded(work, job, ref, run, send, sample, still_ours)
    parts = []

    def content():
        if not parts:
            parts.append(item_parts(store, identity, keep=not sample, frame_seconds=_frames_of(candidate), pictures='image' in model_info(ref).reads))
            if leaves:      # before anything is built from it, and before its place in the confirmation is taken
                send.counted(identity.kind, parts[0].digest)
        return parts[0]
    speak = None
    if speech:
        from .timed_transcript import transcribe
        def speak(decoder):
            return transcribe(job, decoder)
    request = ModelRequest(candidate['instruction'], candidate['output']['kind'], identity.kind, suffix,
                           lambda: content().words, pictures=lambda: content().pictures, speech=speak)
    outcome = call_model(ref, request, vault_id=run['plan']['vault_id'], send=send)
    still_ours()
    work.accept(outcome)
    ledger.measure(ref.key, identity.kind, outcome.seconds)
    if sample:
        return 'done', {'text': outcome.result.text, 'confidence': outcome.result.confidence, 'seconds': outcome.seconds,
                        'model': outcome.info.name, 'provider': outcome.info.provider}
    work.deliver(job, outcome)
    return 'done', None


def _embedded(work, job, ref, run, send, sample, still_ours):
    """An item of work that calls its model many times, each call checked like any other."""
    suffix = os.path.splitext(job.identity.path)[1].lower()

    def ask(read):
        request = ModelRequest(job.candidate['instruction'], job.candidate['output']['kind'], job.identity.kind, suffix, read)
        outcome = call_model(ref, request, vault_id=run['plan']['vault_id'], send=send)
        still_ours()
        work.accept(outcome)
        return outcome
    made = work.embed(job, ask, sample)
    if made['seconds'] is not None:
        ledger.measure(ref.key, job.identity.kind, made['seconds'])
    if not sample:
        return 'done', None
    return 'done', {'text': f"{made['places']} places tried", 'confidence': None, 'seconds': made['seconds'] or 0,
                    'model': model_info(ref).name, 'provider': None}


def _runs_of(vault_id, task_id=None, states=None, mode=None):
    """The ledger's runs whose plan names this vault. A vault's ledger is its own index, so a run naming another vault
    is there only if the index was copied or carried over; it is never listed, settled, resumed or scheduled here."""
    return ledger.runs(task_id, states, mode, vault_id=vault_id)


def _planned_entries(store, run):
    plan = run['plan']
    if plan.get('paths') is not None:
        return resolve(store, {'type': 'selection', 'paths': plan['paths']}) if plan['paths'] else []
    if run['mode'] != 'sample':
        return resolve(store, plan['scope'])
    for earlier in reversed(_runs_of(plan.get('vault_id'), run['task_id'], mode='sample')):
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
            state, result = _do_item(store, run, row, revoked, cancelled)
            ledger.finish_item(row, state, result=result)
        except _Paused:
            ledger.set_state(run_id, 'paused')
            update(state='idle', phase='', completed=finished, queued=total)
            return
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
        for candidate in run['plan']['candidates']:
            work = WORK[OUTPUTS[candidate['output']['kind']]]
            if hasattr(work, 'finish'):     # what a kind of work does once a run has seen the whole scope
                work.finish(store, run)
    ledger.set_state(run_id, 'finished')
    update(state='idle', phase='', completed=finished, queued=total)


def _going(store, run, row, candidate, info):
    """(identity, digest of what would go) if this item will leave, None if the record already has the result, or
    ItemFailed saying why it certainly cannot go: the same limits the send applies, so what the
    question counts is what goes. A size that decides it is looked at before anything is read."""
    path = row['path']
    if not readable(path):
        raise ItemFailed(NOT_READ)
    if path.split('/')[0] not in store.folders:
        raise ItemFailed(GONE)
    if not can_read(info, row['kind'], os.path.splitext(path)[1].lower()):
        raise ItemFailed(CANNOT_READ)
    try:
        check_size(row['kind'], path, store.size_of(path))
        identity = store.identify(path)
        job = Job(store, identity, candidate, run['plan']['review'], run['task_id'])
        if run['mode'] != 'sample' and WORK[OUTPUTS[candidate['output']['kind']]].already_done(job):
            return None
        if row['kind'] == 'image':
            return identity, None
        parts = item_parts(store, identity, keep=run['mode'] != 'sample', frame_seconds=_frames_of(candidate), pictures='image' in info.reads)
        item_words(parts.words)
        for picture in parts.pictures:
            check_picture(len(picture.data))
        return identity, parts.digest
    except Exception as error:  # noqa: BLE001 - one item must never stop the question
        raise ItemFailed(_reason(error)) from None


def _binding(run, rows):
    plan = run['plan']
    whole = {'run': run['id'], 'task': run['task_id'], 'mode': run['mode'], 'vault': plan['vault_id'], 'label': plan['label'],
             'scope': plan['scope_digest'], 'candidates': plan['candidates'], 'rows': rows}
    return hashlib.sha256(json.dumps(whole, sort_keys=True).encode()).hexdigest()


def prepare_send(store, run_id, cancelled, update, revoked=lambda: False, seconds=PREPARE_SECONDS, clock=time.monotonic):
    """The worker's side of a question: exactly what would leave, in order, and how many items stay
    behind for each reason. Stopped like any job, and given an overall deadline."""
    run = ledger.run(run_id)
    if run is None or run['state'] != 'preparing':
        return
    end = clock() + seconds

    def halt(reason=None):
        ledger.set_state(run_id, 'paused', reason)
        update(state='idle', phase='', completed=0, queued=0)
    if not run['planned']:
        ledger.plan_items(run_id, _planned_entries(store, run), len(run['plan']['candidates']), run['task_id'] if run['plan'].get('paths') is not None else None)
    rows, left = [], {}
    pending = ledger.pending(run_id)
    for number, row in enumerate(pending):
        if cancelled() or revoked():
            return halt()
        if clock() > end:
            return halt(PREPARE_LATE)
        update(state='processing', phase='task', completed=number, queued=len(pending))
        candidate = run['plan']['candidates'][row['candidate']]
        ref = ModelRef(**candidate['model'])
        try:
            info = model_info(ref)
        except ModelRefused:    # the run is refused for this before anything goes
            continue
        if info.runs != LEAVES:
            continue
        try:
            going = _going(store, run, row, candidate, info)
        except ItemFailed as error:
            left[str(error)] = left.get(str(error), 0) + 1
            continue
        if going is not None:
            rows.append({'seq': row['seq'], 'candidate': row['candidate'], 'path': row['path'], 'kind': row['kind'],
                         'source': ref.source, 'model': ref.id, 'fingerprint': going[0].fingerprint, 'content_digest': going[1]})
    if cancelled() or revoked():    # the last read may have outlasted either: no question from late work
        return halt()
    if clock() > end:
        return halt(PREPARE_LATE)
    ledger.prepared_send(run_id, rows, [{'reason': reason, 'items': count} for reason, count in sorted(left.items())])
    ledger.set_state(run_id, 'asking')
    update(state='idle', phase='', completed=len(pending), queued=len(pending))


def run_job(request, cancelled, update, revoked=lambda: False):
    """The worker's side, under the job leases. Its catalogue stays the engine's; only this
    vault's index and record are written."""
    place = place_from(request['place'])
    indexes.open(place.vault_id)
    work = prepare_send if request.get('prepare') else run_items
    with vault_store(place) as store:
        work(store, request['run_id'], cancelled, update, revoked)


_ALL = object()    # failures with no reason filter


def is_retry(run):
    """A retry of failed items (`retryItems`): its plan names what it retries. Run on the worklist never resumes one."""
    return 'retry_of' in run['plan']


def _reasons_of(reason):
    """The reasons a page is filtered by, or None for no filter. Refused unless one reason, None, or a short list of them."""
    reasons = None if reason is _ALL else reason if isinstance(reason, list) else [reason]
    if reasons is not None and (not 1 <= len(reasons) <= MAX_REASONS or not all(entry is None or isinstance(entry, str) and len(entry) <= 2000 for entry in reasons)):
        raise TaskError('Choose a reason from the list.')
    return reasons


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
            ledger.set_state(run['id'], 'paused', INTERRUPTED)
            return ledger.run(run['id'])
        return run

    def _runs(self, task_id=None, states=None, mode=None):
        return _runs_of(self.place.vault_id, task_id, states, mode)

    def _task_of(self, run):
        return next((task for task in self.tasks.list() if task['id'] == run['task_id']), None)

    def _launch(self, run_id):
        """The one way a run is admitted, new or resumed, by a person or a schedule. A run that no
        longer matches its task ends here, so nothing is written to an old plan. A run that would
        send and has no confirmation waits for a person; a schedule cannot give one."""
        run = ledger.run(run_id)
        task = self._task_of(run)
        if not plan_matches(run, task):
            ledger.drop_send(run_id)
            ledger.set_state(run_id, 'stopped', TASK_CHANGED)
            return
        try:
            for candidate in run['plan']['candidates']:
                issue = model_issue(ModelRef(**candidate['model']), self.place.vault_id, send=RunSend(run_id, 'granted'))
                if issue:
                    ledger.set_state(run_id, 'waiting', issue)
                    return
        except NeedsConfirmation as error:
            ledger.set_state(run_id, 'paused', str(error))
            return
        except ModelRefused as error:
            ledger.set_state(run_id, 'refused', str(error))
            return
        if self.manager.busy():
            ledger.set_state(run_id, 'queued', 'Another task is running. This one starts next.')
            return
        ledger.set_state(run_id, 'starting')
        ledger.set_send_state(run_id, 'granted', 'live')
        place = self.place
        try:
            self.manager.start('task', {'run_id': run_id, 'task_name': task['name'], 'place': dict(
                vault_id=place.vault_id, record=place.record, folders=list(place.folders), epoch=place.epoch)})
        except DesktopError as error:
            ledger.set_send_state(run_id, 'live', 'granted')
            ledger.set_state(run_id, 'queued', str(error))

    def _plan(self, task, candidates, paths=None, trigger='person'):
        return _plan_of(self.place.vault_id, task, candidates, paths, trigger)

    def _new_run(self, task, paths=None, trigger='person', marks=None):
        run_id = ledger.new_run(task['id'], 'run', self._plan(task, [_current(task)], paths, trigger) | (marks or {}), 'queued')
        self._launch(run_id)
        return run_id

    # -- what leaves this Mac, for main's question
    def _may_send(self, candidates):
        """Whether these need the question. In a Local only vault they do not: they are refused."""
        return any(model_leaves(ModelRef(**entry['model'])) for entry in candidates) and not vault_access(self.place.vault_id).local_only

    @staticmethod
    def _digest(nonce):
        return hashlib.sha256(nonce.encode()).hexdigest()

    def _prepare(self, run_id):
        """Hands the reading of what would leave to a worker, under the job path: it can be stopped,
        and it holds nothing here. One job runs at a time, so a busy engine says so."""
        ledger.drop_send(run_id)
        ledger.set_state(run_id, 'preparing')
        place, task = self.place, self._task_of(ledger.run(run_id))
        try:
            self.manager.start('task', {'run_id': run_id, 'prepare': True, 'task_name': task['name'] if task else None, 'place': dict(
                vault_id=place.vault_id, record=place.record, folders=list(place.folders), epoch=place.epoch)})
        except DesktopError as error:
            ledger.set_state(run_id, 'paused', str(error))
            raise TaskError(BUSY) from None
        return self._preparing(ledger.run(run_id))

    def _preparing(self, run):
        return {'preparing': True, 'runId': run['id'], 'view': self._view(run)}

    def _question(self, run, task):
        """The prepared items, as main's question. Only this holds a nonce, and it goes no further."""
        rows = ledger.send_rows(run['id'])
        nonce = secrets.token_hex(32)
        ledger.ask_send(run['id'], self._digest(nonce), _binding(run, rows))
        if not rows:    # nothing would leave, so there is nothing to ask
            ledger.grant_send(run['id'], self._digest(nonce), _binding(run, rows))
            self._launch(run['id'])
            return {'asks': False, 'view': self.status(run['id'])}
        sends = {}
        for row in rows:
            company = model_info(ModelRef(row['source'], row['model'])).provider
            line = sends.setdefault((company, row['model']), {'company': company, 'model': row['model'], 'items': 0, 'kinds': set()})
            line['items'] += 1
            line['kinds'].add(row['kind'])
        return {'asks': True, 'runId': run['id'], 'nonce': nonce, 'taskName': task['name'], 'items': len(rows), 'leftOut': ledger.send_left_out(run['id']),
                'sends': [line | {'kinds': sorted(line['kinds'])} for line in sends.values()]}

    def _ask(self, run, task):
        ready = run['state'] == 'asking' and ledger.send_state(run['id']) in ('prepared', 'asked')
        return self._question(run, task) if ready else self._prepare(run['id'])

    def askRun(self, taskId, runId=None):
        """Main's first step on Run. `asks` False means Run needs no question, or the run is already
        going, or there was nothing to ask about. `preparing` means a worker is finding out what
        would leave, and `askStatus` says when it knows. Nothing here reads an item. With `runId`,
        only that run of this task is resumed (a recovery view's Resume); without, a retry is never
        what Run carries on."""
        task = self.tasks.get(taskId)
        target = self._task_run(task, runId) if runId is not None else None
        if not self._may_send([_current(task)]):
            return {'asks': False}
        for run in [target] if target else self._runs(task['id'], mode='run'):
            run = self._settled(run)
            if run['state'] == 'preparing':
                return self._preparing(run)
            ours = target is not None or not is_retry(run)
            if run['state'] in ledger.ACTIVE or (ours and run['state'] in ledger.RESUMABLE and ledger.send_state(run['id']) == 'granted'):
                return {'asks': False}
            if ours and run['state'] in (*ledger.RESUMABLE, 'asking'):
                if plan_matches(run, task):
                    return self._ask(run, task)
                ledger.drop_send(run['id'])
                ledger.set_state(run['id'], 'stopped', TASK_CHANGED)
        if target is not None:
            return {'asks': False}      # nothing to resume: `run` says why
        self._free()
        return self._prepare(ledger.new_run(task['id'], 'run', self._plan(task, [_current(task)]), 'preparing'))

    def askSample(self, taskId, candidates=None):
        task = self.tasks.get(taskId)
        columns = self._columns(task, candidates)
        if not self._may_send(columns):
            return {'asks': False}
        self._free()
        return self._prepare(ledger.new_run(task['id'], 'sample', self._plan(task, columns), 'preparing'))

    def _free(self):
        if self.manager.busy():
            raise TaskError(BUSY)

    def askStatus(self, runId):
        """Main's look at a preparation. `ended` means there will be no question for this run."""
        run = self._own_settled_run(runId)
        if run['state'] == 'preparing' or self._holds(run['id']):   # or its worker is on its way out
            return self._preparing(run)
        task = self._task_of(run)
        if run['state'] == 'asking' and plan_matches(run, task):
            return self._question(run, task)
        return {'ended': True, 'view': self._view(run)}

    def grantSend(self, runId, nonce):
        """The person's yes, carried by main. It holds only for what they were shown: the rows are
        fixed, and each is proved again as it leaves, so nothing here reads an item."""
        run = self._own_settled_run(runId)
        same = isinstance(nonce, str) and plan_matches(run, self._task_of(run))
        if not same or not ledger.grant_send(run['id'], self._digest(nonce), _binding(run, ledger.send_rows(run['id']))):
            if ledger.send_state(run['id']) == 'asked':
                self.cancelSend(runId)
            raise TaskError(SEND_CHANGED)
        self._launch(run['id'])
        return self.status(runId)

    def cancelSend(self, runId):
        """No: nothing is sent, and a run that existed only for this question ends."""
        run = self._own_settled_run(runId)
        ledger.drop_send(run['id'])
        if run['state'] == 'asking':
            tally = ledger.counts(run['id'])
            begun = tally['done'] + tally['skipped'] + tally['failed'] > 0
            ledger.set_state(run['id'], 'paused' if begun else 'stopped', SEND_CANCELLED)
        return self.status(runId)

    # -- verbs
    def list(self):
        latest, paused_retries = {}, {}
        for run in ledger.runs(mode='run', vault_id=self.place.vault_id, include_legacy=True):
            task_id = run['task_id']
            latest[task_id] = run
            # A newer full run can become lastRun while this retry still awaits its own Resume.
            if run['plan'].get('vault_id') is not None and run['state'] == 'paused' and is_retry(run):
                paused_retries[task_id] = run
        tasks = []
        for task in self.tasks.list():
            task_id = task['id']
            last, retry = latest.get(task_id), paused_retries.get(task_id)
            last_view = self._view(last) if last is not None else None
            retry_view = last_view if retry is last else self._view(retry) if retry is not None else None
            tasks.append(task | {'lastRun': last_view, 'pausedRetry': retry_view,
                                 'outstandingFailed': sum(row['count'] for row in ledger.outstanding_reasons(self.place.vault_id, task_id, task['label']))})
        return tasks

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

    def run(self, taskId, runId=None):
        """Run now, whatever the saved schedule. Carries on from where a stopped-short run got to,
        if the task is still what it planned; otherwise it gives way to a new run. A retry is never
        carried on here: Run is the task's whole scope. With `runId`, only that run of this task is
        resumed, through the same admission."""
        task = self.tasks.get(taskId)
        if runId is not None:
            run = self._settled(self._task_run(task, runId))
            if run['state'] in ledger.ACTIVE:
                return self._view(run)
            if run['state'] not in ledger.RESUMABLE:
                raise TaskError(RUN_NOT_RESUMABLE)
            ledger.set_trigger(run['id'], 'person')
            self._launch(run['id'])
            return self.status(run['id'])
        for run in self._runs(task['id'], mode='run'):
            run = self._settled(run)
            if run['state'] in ledger.ACTIVE:
                return self._view(run)
            if run['state'] in ledger.RESUMABLE and not is_retry(run):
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
        indexes.refresh_record_item(self.place.vault_id, self.store, path)
        return {'taskId': task['id'], 'path': path}

    def sample(self, taskId, candidates=None):
        """Try the task on the sample, with its own model and instruction or with up to four
        others. Tries are kept in the ledger. Nothing reaches the record."""
        task = self.tasks.get(taskId)
        run_id = ledger.new_run(task['id'], 'sample', self._plan(task, self._columns(task, candidates)), 'queued')
        self._launch(run_id)
        return self.status(run_id)

    def _columns(self, task, candidates):
        if candidates is None:
            return [_current(task)]
        if isinstance(candidates, list) and 1 <= len(candidates) <= MAX_CANDIDATES:
            columns = [clean_candidate(entry) | {'output': task['output'], 'label': task['label']} for entry in candidates]
            if any(makes_vectors(entry['model']) != (entry['output']['kind'] == 'embedding') for entry in columns):
                raise TaskError('Search needs MultiWell\'s own search model, and that model does nothing else.')
            return columns
        raise TaskError('Try one to four candidates.')

    def _own_settled_run(self, run_id):
        """This vault's run, settled: `_own_run`, then a run that says it is going with no job behind it is recorded
        as interrupted. Every verb that names a run comes through here or `_own_run`."""
        return self._settled(self._own_run(run_id))

    def _view(self, run):
        return self._view_of(run, ledger.counts(run['id']), ledger.sent(run['id']))

    @staticmethod
    def _view_of(run, tally, sent):
        return {'runId': run['id'], 'taskId': run['task_id'], 'mode': run['mode'], 'state': run['state'], 'reason': run['reason'],
                'review': run['plan']['review'], 'total': sum(tally.values()), 'done': tally['done'], 'skipped': tally['skipped'],
                'failed': tally['failed'], 'remaining': tally['pending'], 'sent': sent,
                'createdAt': run['created_at'], 'finishedAt': run['finished_at']}

    def status(self, runId):
        return self._view(self._history_run(runId, settle=True))

    def pause(self, runId):
        """The run stops after the item it is on, and Run carries on from there."""
        run = self._own_settled_run(runId)
        if self._holds(run['id']):
            self.manager.pause()
        elif run['state'] in ('queued', 'waiting'):
            ledger.drop_send(run['id'])
            ledger.set_state(run['id'], 'paused')
        return self.status(runId)

    def stop(self, runId):
        """The run ends. Results made so far are kept."""
        run = self._own_settled_run(runId)
        if self._holds(run['id']):
            self.manager.stop()
        if run['state'] in (*ledger.ACTIVE, *ledger.RESUMABLE, 'asking'):
            ledger.drop_send(run['id'])
            ledger.set_state(run['id'], 'stopped')
        return self.status(runId)

    def failures(self, runId, offset=0, reason=_ALL):
        """A page of a run's failed items, each with its kind and reason. `reason` keeps only one reason, or any of a
        short list of them; None is the rows with no reason."""
        self._history_run(runId, settle=True)
        if type(offset) is not int or not 0 <= offset <= MAX_OFFSET:
            raise TaskError('Choose a page of the list.')
        return {'failures': ledger.failures(runId, PAGE, offset, _reasons_of(reason))}

    def failureReasons(self, runId):
        """Each reason the run's failed items gave, with its count. Read only: a run that says it is going is not settled here."""
        return ledger.failure_reasons(self._history_run(runId)['id'])

    def _task_run(self, task, run_id, refusal=RUN_NOT_THIS):
        """One of this task's own runs, in this vault, that works on the record (not a sample)."""
        run = ledger.run(run_id) if isinstance(run_id, str) else None
        if run is None or run['task_id'] != task['id'] or run['mode'] != 'run' or run['plan'].get('vault_id') != self.place.vault_id:
            raise TaskError(refusal)
        return run

    def outstandingFailures(self, taskId, offset=0, reason=_ALL):
        """A page of the task's outstanding failures: items whose latest attempt by this task, at its current
        instruction version, failed. A later run that did or skipped an item clears it. Read only."""
        task = self.tasks.get(taskId)
        if type(offset) is not int or not 0 <= offset <= MAX_OFFSET:
            raise TaskError('Choose a page of the list.')
        return {'failures': ledger.outstanding_failures(self.place.vault_id, task['id'], task['label'], PAGE, offset, _reasons_of(reason))}

    def outstandingReasons(self, taskId):
        """Each reason the task's outstanding failures gave, with its count. Read only."""
        task = self.tasks.get(taskId)
        return ledger.outstanding_reasons(self.place.vault_id, task['id'], task['label'])

    def _retry(self, taskId, runId, paths):
        """The task and the items of a retry, refused unless nothing of this task is going or waiting to go, and the
        items are failed items of one of this task's own runs in this vault, or with no run named, outstanding failures
        of the task."""
        task = self.tasks.get(taskId)
        run = self._task_run(task, runId, RETRY_NOT_THIS_RUN) if runId is not None else None
        if (not isinstance(paths, list) or not 1 <= len(paths) <= MAX_RETRY or len(set(map(str, paths))) != len(paths)
                or not all(isinstance(path, str) and 0 < len(path) <= MAX_ITEM_PATH for path in paths)):
            raise TaskError(RETRY_CHOOSE)
        if run is not None and ledger.failed_among(run['id'], paths) != set(paths):
            raise TaskError(RETRY_NOT_FAILED)
        if run is None and ledger.outstanding_among(self.place.vault_id, task['id'], task['label'], paths) != set(paths):
            raise TaskError(RETRY_NOT_OUTSTANDING)
        if any(self._settled(other)['state'] in (*ledger.ACTIVE, 'asking', 'queued') for other in self._runs(task['id'])):
            raise TaskError(RETRY_BUSY)
        return task, list(paths), {'retry_of': runId}

    def askRetry(self, taskId, runId, paths):
        """Main's first step on a retry, as `askRun` is on Run: a retry that sends anything gets its own run, prepared
        for main's question. The checks are the retry's own."""
        task, paths, marks = self._retry(taskId, runId, paths)
        if not self._may_send([_current(task)]):
            return {'asks': False}
        self._free()
        return self._prepare(ledger.new_run(task['id'], 'run', self._plan(task, [_current(task)], paths) | marks, 'preparing'))

    def retryItems(self, taskId, runId, paths):
        """Run the task again on failed items: of one of its runs, or with `runId` None its outstanding failures. A new
        run of exactly these, marked as a retry, admitted like any other. Other results are kept; an item whose record
        already has the result is skipped."""
        task, paths, marks = self._retry(taskId, runId, paths)
        return self.status(self._new_run(task, paths, 'person', marks))

    # -- reads of one run, for the running and recovery views. They hold no control lock and write nothing: a run
    # that says it is going with no job behind it is read as interrupted here, and `_settled` records that later.
    def _own_run(self, run_id, *, include_legacy=False):
        """The one lookup of a run by id. A run whose plan names another vault is refused exactly as a missing one is,
        so a vault learns nothing of another's runs, and nothing here or in its worker is touched."""
        run = ledger.run(run_id) if isinstance(run_id, str) else None
        permitted = (self.place.vault_id, None) if include_legacy else (self.place.vault_id,)
        if run is None or run['plan'].get('vault_id') not in permitted:
            raise TaskError(RUN_GONE)
        return run

    def _history_run(self, run_id, *, settle=False):
        run = self._own_run(run_id, include_legacy=True)
        # A legacy plan can be shown from its own index but cannot resume or be updated by a status read.
        return self._settled(run) if settle and run['plan'].get('vault_id') is not None else run

    def runItems(self, runId, offset=0):
        """One page of a run's items, in plan order: where each is, its state and the engine's reason."""
        self._history_run(runId)
        if type(offset) is not int or not 0 <= offset <= MAX_OFFSET:
            raise TaskError('Choose a page of the list.')
        return {'items': ledger.item_page(runId, PAGE, offset)}

    def _paused_by(self, run):
        if run['state'] in ledger.ACTIVE:
            return None if self._holds(run['id']) else 'interrupted'
        if run['state'] != 'paused':
            return None
        return {None: 'person', INTERRUPTED: 'interrupted', REVOKED: 'access', SEND_CANCELLED: 'send-cancelled'}.get(run['reason'])

    def _changed_proposals(self, run):
        """The vault paths of originals whose proposals from this run's task no longer match them, so cannot be accepted. Only a run with
        at most CHANGES_CHECKED results is checked, each original read at most FINGERPRINT_LIMIT bytes on its own
        descriptor, and the whole check within SUMMARY_BYTES and SUMMARY_SECONDS: past any of these it is None (not
        checked). A disconnected folder is not read, and an original that cannot be read now counts as changed. The paths
        are only of originals actually checked, in path order, so a partial check names none."""
        paths = ledger.done_paths(run['id'], CHANGES_CHECKED + 1)
        if len(paths) > CHANGES_CHECKED:
            return None
        changed, spent, end = [], 0, _clock() + SUMMARY_SECONDS
        for path in paths:
            self._watch()
            if path.split('/')[0] not in self.store.folders:
                continue
            try:
                record = self.store.load(path)
            except (RecordError, OSError):
                continue
            waiting = [p for p in record.pending_proposals() if record._task_of(p) == run['task_id']] if record else []
            if not waiting:
                continue
            if _clock() > end:
                return None
            try:
                now, read = _bounded_fingerprint(self.store, path, min(FINGERPRINT_LIMIT, SUMMARY_BYTES - spent), end)
                spent += read
            except _NotChecked:
                return None
            except (RecordError, OSError):
                now = None
            if now != record.meta['fingerprint'] or any(p.get('input_digest') != now for p in waiting):
                changed.append(path)
        return changed

    def runSummary(self, runId):
        """What a stopped-short run kept and what is left: why it is paused, how many waiting items are in a folder that
        is not connected now, how many originals changed under their proposals, and whether the run still matches its
        saved task (`compatible`, the test Run uses): a run that does not cannot be resumed, only replaced. Summaries of
        the same run asked at the same time share one comparison of the originals, the only costly part; each caller
        then reads the run's state, counts and why it stopped afresh, so a caller never gets another's older run."""
        run = self._history_run(runId)
        key = (self.place.vault_id, run['id'], self.place.epoch, tuple(sorted(self.store.folders)))
        changed = _coalesced(key, lambda: self._changed_proposals(run))
        run = ledger.run(run['id']) or run
        tally = ledger.counts(run['id'])
        folders = set(self.store.folders)
        disconnected = sum(n for folder, n in ledger.pending_folders(run['id']).items() if folder not in folders)
        return {'kept': tally['done'], 'pending': tally['pending'], 'failed': tally['failed'], 'pausedBy': self._paused_by(run),
                'disconnected': disconnected, 'changedProposals': None if changed is None else len(changed), 'changedPaths': changed,
                'compatible': plan_matches(run, self._task_of(run))}

    def sampleResults(self, runId):
        run = self._history_run(runId, settle=True)
        if run['mode'] != 'sample':
            raise TaskError('This run is not a sample.')
        return {**self._view(run), 'candidates': run['plan']['candidates'], 'items': ledger.items(runId)}

    def archiveItems(self, offset=0, tag=None, kinds=None):
        """Bounded accepted-record previews. Canonical tags and records remain intact. `person` is the part of
        `tags` that is the person's own; `kinds` keeps only items of those kinds, as a saved gallery names them."""
        if type(offset) is not int or offset < 0 or tag is not None and (not isinstance(tag, str) or len(tag) > 200):
            raise TaskError('Choose a page and category.')
        if kinds is not None and (not isinstance(kinds, list) or not kinds or any(kind not in KIND_EXTENSIONS for kind in kinds)):
            raise TaskError('Choose a kind of file.')
        items, categories, unreadable, used = [], set(), 0, 16384 + 128 * 1204
        limited = False
        next_offset = None
        for index, row in enumerate(self.store.rebuild()):
            if index < offset:
                continue
            self._watch()
            if index - offset >= RECORD_SCAN_PAGE or len(items) >= 40:
                next_offset = index
                break
            if not hasattr(row, 'path'):
                unreadable += 1
                continue
            all_tags = dict.fromkeys([*row.tags, *row.machine_tags])
            tags = []
            tags_limited = False
            for value in all_tags:
                if len(value) > 200:
                    tags_limited = limited = True
                    continue
                if len(categories) < 128 or value in categories:
                    categories.add(value)
                else:
                    limited = True
                if len(tags) < 64:
                    tags.append(value)
                else:
                    tags_limited = True
            if tag and tag not in all_tags or kinds and row.kind not in kinds:
                continue
            item = {'path': row.path, 'kind': row.kind, 'tags': tags, 'tagsLimited': tags_limited,
                    'person': [value for value in tags if value in row.tags],
                    'description': row.machine.get('description', '')[:2000]}
            size = _json_bytes(item)
            if used + size > RECORD_PAGE_BYTES:
                next_offset = index
                break
            items.append(item)
            used += size
        return {'items': items, 'categories': sorted(categories), 'categoriesLimited': limited,
                'nextOffset': next_offset, 'unreadable': unreadable}

    def reviewItems(self, taskId, offset=0):
        """At most 20 candidates/512 KiB; an explicit cursor also advances within a record.

        Cursor revision/path pin the intra-record position. A changed record requires refresh,
        rather than silently skipping a newly pending candidate after a decision or external edit.
        """
        self.tasks.get(taskId)
        cursor = offset if isinstance(offset, dict) else None
        if cursor is not None:
            if (set(cursor) != {'record', 'proposal', 'path', 'revision'}
                    or any(type(cursor[k]) is not int or cursor[k] < 0 for k in ('record', 'proposal'))
                    or not isinstance(cursor['path'], str) or len(cursor['path']) > 4096
                    or not isinstance(cursor['revision'], str) or len(cursor['revision']) != 64):
                raise TaskError('Choose a page of results. Refresh the results.')
            start, proposal_start = cursor['record'], cursor['proposal']
        elif type(offset) is int and offset >= 0:
            start, proposal_start = offset, 0
        else:
            raise TaskError('Choose a page of results.')
        items, blocked, unreadable, used, count = [], [], 0, 16384, 0
        next_offset = None
        found_cursor = cursor is None
        for index, row in enumerate(self.store.rebuild()):
            if index < start:
                continue
            self._watch()
            if index - start >= RECORD_SCAN_PAGE or count >= 20:
                next_offset = index
                break
            if not hasattr(row, 'path'):
                if index == start and cursor:
                    raise TaskError('The record changed. Refresh the results.')
                unreadable += 1
                continue
            try:
                record = self.store.load(row.path)
            except (RecordError, OSError):
                record = None
            if index == start and cursor:
                if record is None or row.path != cursor['path'] or record._base != cursor['revision']:
                    raise TaskError('The record changed. Refresh the results.')
                found_cursor = True
            if record is None:
                unreadable += 1
                continue
            proposals = [p for p in record.pending_proposals() if record._task_of(p) == taskId]
            begin = proposal_start if index == start else 0
            for position in range(begin, len(proposals)):
                proposal = proposals[position]
                here = {'record': index, 'proposal': position, 'path': row.path, 'revision': record._base}
                if count >= 20:
                    return {'items': items, 'blocked': blocked, 'nextOffset': here, 'unreadable': unreadable}
                item = _review_item(record, row.path, proposal)
                size = _json_bytes(item)
                if size > REVIEW_CANDIDATE_BYTES:
                    refusal = {'path': row.path, 'proposalId': proposal['id'], 'revision': record._base, 'reason': REVIEW_TOO_LARGE}
                    size = _json_bytes(refusal)
                    target, value = blocked, refusal
                else:
                    target, value = items, item
                if used + size > RECORD_PAGE_BYTES:
                    return {'items': items, 'blocked': blocked, 'nextOffset': here, 'unreadable': unreadable}
                target.append(value)
                used += size
                count += 1
        if not found_cursor:
            raise TaskError('The record changed. Refresh the results.')
        return {'items': items, 'blocked': blocked, 'nextOffset': next_offset, 'unreadable': unreadable}

    def decideProposal(self, taskId, path, proposalId, action, revision, text=None):
        """Use existing optimistic record writes; bind the decision to task, source and proposal."""
        self.tasks.get(taskId)
        if action not in ('accept', 'edit', 'reject') or not isinstance(path, str) or not isinstance(proposalId, str):
            raise TaskError('Choose a proposal and a review action.')
        if action == 'edit' and (not isinstance(text, str) or not text.strip() or len(text) > 32000):
            raise TaskError('Edited text must contain 1 to 32,000 characters.')
        record = self.store.load(path)
        if record is not None and (not isinstance(revision, str) or record._base != revision):
            raise TaskError('The record changed since it was shown. Refresh before deciding.')
        proposal = next((p for p in record.pending_proposals() if p['id'] == proposalId and record._task_of(p) == taskId), None) if record else None
        if proposal is None:
            raise TaskError('This proposal changed or was already reviewed. Refresh the results.')
        if action != 'reject' and _json_bytes(_review_item(record, path, proposal)) > REVIEW_CANDIDATE_BYTES:
            raise TaskError(REVIEW_TOO_LARGE)
        identity = self.store.identify(path)
        if identity.fingerprint != record.meta['fingerprint'] or proposal['input_digest'] != identity.fingerprint:
            raise TaskError('The original changed. This proposal cannot be accepted or edited.')
        if action == 'edit':
            record.edit_proposal(proposalId, text)
        elif action == 'accept':
            record.accept_proposal(proposalId)
        else:
            record.reject_proposal(proposalId)
        def still_current():
            self._watch()
            if self.store.identify(path).fingerprint != identity.fingerprint:
                raise TaskError('The original changed during review. Refresh the results.')
        self.store.save(record, still_current)
        indexes.refresh_record_item(self.place.vault_id, self.store, path)    # what was accepted is found at once
        return {'saved': True}

    def coverage(self):
        return coverage(self.store)

    def receipt(self, taskId=None):
        """What a task's latest work left, for a person coming back: read only and outside the control lock, so it
        settles no run and writes nothing, not even the ledger's tables (`ledger.receipt_reads`). Each item the task's
        scope covers now is counted once, in the first of:

          awaiting   a proposal from this task waits for review (pending or edited)
          accepted   the record holds an active entry this task made (accepted from review, or written directly)
          rejected   a person rejected this task's result and has not asked again
          failed     an outstanding failure: its latest attempt by this task, at its current instruction, failed
          remaining  none of these: still to process

        so `completed = accepted + awaiting + rejected` and `scope = completed + failed + remaining` always hold.
        A result is this task's by its instruction version `<task id>.<n>`, so every version of the task counts.
        `failed` counts outstanding failures in the scope now and not completed since (ticket 05's outstanding
        failures, so a retry that succeeded clears them). `everRan` is whether a full run was ever started or the
        record holds a result of this task. A sample never writes to the record, so a task only tried on a sample
        (`sampleOnly`) has not run. Receipts of one task asked at the same time share one walk of its scope."""
        task = self.tasks.get(taskId)
        if OUTPUTS[task['output']['kind']] != 'record':
            raise TaskError('Make searchable says what it covered in its own check.')
        key = ('receipt', self.place.vault_id, task['label'], scope_digest(task['scope']), self.place.epoch, tuple(sorted(self.store.folders)))

        def read(con):
            within, state = self._receipt_states(task)
            seen, running = ledger.receipt_reads(self.place.vault_id, {task['id']: task['label']}, con)
            return self._receipt(task, within, state, seen[task['id']]), running

        try:
            answer = _coalesced(key, lambda: self._receipt_snapshot(read))
        except ledger.ReceiptLedgerChanged:
            raise TaskError(RECEIPT_UNREADABLE) from None
        self._watch()
        return answer

    def receipts(self):
        """Read all record-writing tasks' receipts from one inventory and one read-only ledger snapshot."""
        tasks = [task for task in self.tasks.list() if OUTPUTS[task['output']['kind']] == 'record']
        self._watch()
        if not tasks:
            return {'receipts': {}}
        try:
            return self._receipt_snapshot(lambda con: self._batch_receipts(tasks, con))
        except ledger.ReceiptLedgerChanged:
            return {'receipts': {task['id']: {'error': RECEIPT_UNREADABLE} for task in tasks}}

    def _receipt_snapshot(self, read):
        replaced = False
        for attempt in range(2):
            self._watch()
            try:
                with ledger.receipt_snapshot() as (con, ledger_unchanged), self.store.watch_receipt_files() as files_unchanged:
                    if con is None and replaced:
                        raise ledger.ReceiptLedgerChanged
                    answer, running = read(con)
                    # A running task keeps updating the ledger and its records. Show its latest acknowledged counts.
                    steady = running or (files_unchanged(self._watch) and ledger_unchanged())
                    self._watch()
                    if steady:
                        return answer
            except ledger.ReceiptLedgerChanged:
                self._watch()
                if attempt:
                    raise
                replaced = True
        return answer | {'changing': True}

    def _batch_receipts(self, tasks, con):
        items, tagged, states = self._receipt_inventory(tasks)
        from_ledger, running = ledger.receipt_reads(self.place.vault_id, {task['id']: task['label'] for task in tasks}, con)
        receipts = {}
        for task in tasks:
            task_id = task['id']
            try:
                within = self._receipt_scope(task, items, tagged)
                receipts[task_id] = self._receipt(task, within, states[task_id], from_ledger[task_id])
            except (TaskError, RecordError, OSError):
                receipts[task_id] = {'error': RECEIPT_UNREADABLE}
        self._watch()  # A change of grant refuses the entire reply, including any receipts already read.
        return {'receipts': receipts}, running

    def _receipt(self, task, within, state, seen):
        latest = seen['latest']
        tally = dict.fromkeys(('awaiting', 'accepted', 'rejected', 'failed', 'remaining'), 0)
        for path in within:
            tally[state.get(path) or ('failed' if path in seen['outstanding'] else 'remaining')] += 1
        completed = tally['accepted'] + tally['awaiting'] + tally['rejected']
        self._watch()
        return {'taskId': task['id'], 'review': task['review'], 'scope': len(within),
                'latestRun': self._view_of(latest, latest['counts'], latest['sent']) if latest else None,
                'completed': completed, 'accepted': tally['accepted'], 'awaiting': tally['awaiting'], 'rejected': tally['rejected'],
                'remaining': tally['remaining'], 'failed': tally['failed'],
                'sampleOnly': latest is None and seen['sampled'], 'everRan': latest is not None or completed > 0}

    def _receipt_states(self, task):
        items, tagged, states = self._receipt_inventory([task])
        return self._receipt_scope(task, items, tagged), states[task['id']]

    def _receipt_scope(self, task, items, tagged):
        scope = task['scope']
        return {entry.path for entry in resolve(self.store, scope, items=items, tagged=tagged.get(scope.get('tag')))}

    def _receipt_inventory(self, tasks):
        """Walk originals and records once, retaining only scope and result information the receipts need."""
        self._watch()
        items = listed(self.store, watch=self._watch)
        self._watch()
        tagged = {task['scope']['tag']: set() for task in tasks if task['scope']['type'] == 'tag'}
        states = {task['id']: {} for task in tasks}
        for row in self.store.rebuild():
            self._watch()
            if not isinstance(row, IndexRow):
                continue
            if tagged:
                for tag in (*row.tags, *row.machine_tags):
                    if tag in tagged:
                        tagged[tag].add(row.path)
            for status, entries in (('awaiting', row.pending_tasks), ('accepted', row.accepted_by), ('rejected', row.rejected_by)):
                for task_id, count in entries:
                    if count and task_id in states:
                        states[task_id].setdefault(row.path, status)
        return items, tagged, states

    # -- saved organisation (organisation_store.py): galleries, playlists and links, and a person's categories
    def _organisation(self):
        return Organisation(self.store, self.place.members, lambda path: indexes.refresh_record_item(self.place.vault_id, self.store, path))

    def organisations(self):
        return self._organisation().list()

    def saveOrganisation(self, entry=None, revision=None):
        return self._organisation().save(entry, revision)

    def removeOrganisation(self, id=None, revision=None):  # noqa: A002 - the window's name for it
        return self._organisation().remove(id, revision)

    def setCategories(self, path=None, tags=None, revision=None):
        return self._organisation().set_categories(path, tags, revision)

    # -- what Files shows of an item: its record, read only and bounded. Accepted model entries, waiting
    # proposals, the person's tags and notes and the models' tags stay apart, in the record's own words.
    def _item_path(self, path):
        """A vault path the window named, in one of the folders main says this vault holds, here or away."""
        if not isinstance(path, str) or len(path) > MAX_ITEM_PATH:
            raise TaskError(OUTSIDE)
        try:
            parts = check_rel(path)
            check_rel('/'.join(parts[1:]) or '.')    # nothing reserved one segment down, inside the folder
        except ContainmentError:
            raise TaskError(OUTSIDE) from None
        if len(parts) < 2 or parts[0] not in self.place.members:
            raise TaskError(OUTSIDE)
        return parts

    def _original_state(self, path, parts, record):
        """(available | missing | changed | away, checked). An away folder's original is not reached. A present one
        is compared with its record on the descriptor it was opened by, at most FINGERPRINT_LIMIT bytes: one that is
        larger, or changes while it is read, is reported as found and not checked."""
        if parts[0] not in self.store.folders:
            return 'away', False
        try:
            if record is None:
                with self.store.opened(path):
                    return 'available', True
            digest, _read = _bounded_fingerprint(self.store, path, FINGERPRINT_LIMIT)
        except _NotChecked:
            return 'available', False
        except (OSError, RecordError):
            return 'missing', True
        return ('available' if digest == record.meta.get('fingerprint') else 'changed'), True

    def itemRecord(self, path=None):
        """One item's record, as the Files inspector shows it. An original that is gone still has its record."""
        parts = self._item_path(path)
        if kind_for(parts[-1]) is None:
            raise TaskError(NOT_READ)
        try:
            record = self.store.load(path)
        except (RecordError, OSError):
            raise TaskError(RECORD_UNREADABLE) from None
        cut = [False]

        def capped(value, limit=ITEM_TEXT):
            text = value if isinstance(value, str) else ''
            if len(text) > limit:
                cut[0] = True
            return text[:limit]

        def tag_list(values):
            kept = []
            for value in values:
                if not isinstance(value, str) or len(value) > MAX_TAG_CHARS or len(kept) >= ITEM_TAGS:
                    cut[0] = True
                    continue
                kept.append(value)
            return kept

        entries = _entries(record)
        accepted = []
        for name, entry in entries.items():
            if len(accepted) >= ITEM_FIELDS:
                cut[0] = True
                break
            active = (entry or {}).get('active') or {}
            accepted.append({'field': name, 'text': capped(active.get('text')), 'model': capped(active.get('model'), 200),
                             'provider': capped(active['provider'], 200) if isinstance(active.get('provider'), str) else None,
                             'instructionVersion': capped(active.get('instruction_version'), 200), 'generatedAt': capped(active.get('generated_at'), 40)})
        machine_tags = dict.fromkeys(tag for entry in entries.values() for tag in (((entry or {}).get('active') or {}).get('tags') or ()))
        # Which tasks the waiting proposals came from, most first, so a link to review can open the right queue.
        # A proposal with no task is counted in `pending` only.
        pending = record.pending_proposals() if record else []
        by_task = Counter(p['task'] for p in pending if isinstance(p.get('task'), str) and 0 < len(p['task']) <= 200)
        pending_tasks = [{'taskId': task, 'count': n} for task, n in by_task.most_common(ITEM_FIELDS)]
        original, checked = self._original_state(path, parts, record)
        active = (entries.get('transcript') or {}).get('active') or {}
        transcript = active.get('text')
        from .timed_transcript import MAX_TEXT, cues_of
        timed = (record is not None and record.meta['kind'] in ('audio', 'video')
                 and active.get('input_digest') == record.meta['fingerprint']
                 and original != 'changed' and (checked or original in ('away', 'missing'))
                 and isinstance(transcript, str) and len(transcript) <= MAX_TEXT and cues_of(transcript))
        return {'transcript': {'text': transcript, 'model': capped(active.get('model'), 200)} if timed else None,
                'path': path, 'kind': record.meta['kind'] if record else kind_for(parts[-1]), 'original': original, 'checked': checked,
                'accepted': accepted, 'pending': len(pending), 'pendingTasks': pending_tasks,
                'tags': {'person': tag_list(record.tags if record else ()), 'machine': tag_list(machine_tags)},
                'notes': capped(record.notes if record else ''), 'revision': record._base if record else None, 'shortened': cut[0],
                # What the record knows the original by: a saved playlist moment or link names the same fingerprint, so
                # the window can tell an anchor made on other bytes from one made on these (organisation_store.py).
                'fingerprint': record.meta['fingerprint'] if record else None}

    def recordStates(self, paths=None):
        """For gallery captions: which fields each item's record has accepted, and how many results wait.
        An item whose record cannot be read is left out, so its caption claims nothing."""
        if not isinstance(paths, list) or len(paths) > MAX_STATES:
            raise TaskError(f'Choose at most {MAX_STATES} items.')
        for path in paths:
            self._item_path(path)
        states = {}
        for path in dict.fromkeys(paths):
            if kind_for(path.rsplit('/', 1)[-1]) is None:
                continue
            try:
                record = self.store.load(path)
            except (RecordError, OSError):
                continue
            states[path] = {'fields': list(_entries(record))[:ITEM_FIELDS], 'pending': len(record.pending_proposals()) if record else 0}
        return states

    # -- making the vault searchable: the runner's own task, and what a person sees before starting it
    def _watch(self):
        """For a walk of the folders outside the control lock: it ends when access to them changes."""
        if self.place.epoch < _fences.get(self.place.vault_id, 0) or self.place.vault_id not in indexes.opened():
            raise TaskError("This vault's folders changed. Try again.")

    def searchPlan(self):
        """Download, time and place for the whole vault, or why it cannot start."""
        return search_plan(self.store, busy=self.manager.activity, watch=self._watch) | {'searchRun': self._search_run()}

    def searchReadiness(self):
        self._watch()
        value = search_readiness(self.manager.activity()) | {'searchRun': self._search_run()}
        self._watch()
        return value

    def _search_task(self):
        """The task behind Make searchable: the whole-vault embedding task, not one over part of the vault."""
        ours = search_task()
        return next((entry for entry in self.tasks.list() if entry['output']['kind'] == 'embedding' and entry['scope'] == ours['scope']), None)

    def _search_run(self):
        """Which run Make searchable is, and its state, so the window does not have to guess it from the task list."""
        task = self._search_task()
        runs = self._runs(task['id'], mode='run') if task else []
        return {'taskId': task['id'], 'runId': runs[-1]['id'], 'state': runs[-1]['state']} if runs else None

    def searchCoverage(self):
        return search_coverage(self.store, self._watch)

    def makeSearchable(self):
        """The whole vault, in one action. The plan is the run's rows in the ledger, so it survives
        anything, and Run carries on from where it got to. Nothing here lists a folder. When the only thing in the
        way is a job holding the worker, the run is queued behind it (`_launch`), and `tick` starts it later."""
        reason = search_blocked(None)
        if reason:
            raise TaskError(reason)
        return self.run((self._search_task() or self.tasks.create(search_task()))['id'])

    def askRebuild(self):
        """Main's first step on Rebuild: what would be lost, for its native question, and a one-use nonce that goes no
        further than main. The yes holds for this vault and this index, as it stands now, and nothing else."""
        self._free()
        nonce = secrets.token_hex(32)
        ask_rebuild(self.place.vault_id, self._digest(nonce))
        covered = search_coverage(self.store, self._watch)
        items, vectors = held_places()
        return {'nonce': nonce, 'needed': not places_status()['compatible'], 'items': items, 'vectors': vectors, 'time': time_range({kind: line['items'] for kind, line in covered['kinds'].items()}, ledger.measures('multiwell/embedding')), 'cost': REBUILD_COST}

    def rebuildIndex(self, nonce=None):
        """The person's yes, carried by main: this vault's search vectors go, nothing else does, and the next run makes
        them again. Never beside a worker. The window has no way to this: it reaches main's question instead."""
        self._free()
        if not isinstance(nonce, str) or not rebuild_places(self.place.vault_id, self._digest(nonce)):
            raise TaskError(REBUILD_CHANGED)
        return search_coverage(self.store)

    def models(self, kind=None):
        """What can read this kind of file, for this vault."""
        return offers(self.place.vault_id, kind)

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
        for run in self._runs(states=[*ledger.ACTIVE]):
            self._settled(run)
        for run in self._runs(states=['queued', 'waiting']):
            if not self._schedule_allows(run, idleSeconds):
                continue
            self._launch(run['id'])
            if ledger.run(run['id'])['state'] == 'starting':
                return {'started': run['id']}
        held = {run['task_id'] for run in self._runs(states=[*ledger.ACTIVE, *ledger.RESUMABLE])}
        ran, refused = set(), set()
        for run in self._runs(mode='run'):
            (refused if run['state'] == 'refused' else ran).add(run['plan']['label'])
        for task in self.tasks.list():
            if task['id'] in held or task['label'] in refused:
                continue
            due, paths = self._due(task, idleSeconds, ran)
            if due:
                run_id = self._new_run(task, paths, 'schedule')
                return {'started': run_id if ledger.run(run_id)['state'] == 'starting' else None}
        return {'started': None}


VERBS = {'archiveItems': ('offset', 'tag', 'kinds'), 'reviewItems': ('taskId', 'offset'), 'decideProposal': ('taskId', 'path', 'proposalId', 'action', 'revision', 'text'), 'list': (), 'get': ('taskId',), 'create': ('spec',), 'edit': ('taskId', 'changes'), 'run': ('taskId', 'runId'),
         'sample': ('taskId', 'candidates'), 'status': ('runId',), 'pause': ('runId',), 'stop': ('runId',),
         'failures': ('runId', 'offset', 'reason'), 'failureReasons': ('runId',), 'outstandingFailures': ('taskId', 'offset', 'reason'), 'outstandingReasons': ('taskId',), 'retryItems': ('taskId', 'runId', 'paths'), 'askRetry': ('taskId', 'runId', 'paths'),
         'runItems': ('runId', 'offset'), 'runSummary': ('runId',), 'sampleResults': ('runId',), 'coverage': (), 'receipt': ('taskId',), 'receipts': (), 'reask': ('taskId', 'path'),
         'timeRange': ('taskId', 'scope', 'model'), 'tick': ('idleSeconds',), 'models': ('kind',),
         'askRun': ('taskId', 'runId'), 'askSample': ('taskId', 'candidates'), 'askStatus': ('runId',), 'grantSend': ('runId', 'nonce'), 'cancelSend': ('runId',),
         'searchPlan': (), 'searchReadiness': (), 'searchCoverage': (), 'makeSearchable': (), 'askRebuild': (), 'rebuildIndex': ('nonce',),
         'itemRecord': ('path',), 'recordStates': ('paths',),
         'organisations': (), 'saveOrganisation': ('entry', 'revision'), 'removeOrganisation': ('id', 'revision'), 'setCategories': ('path', 'tags', 'revision')}
# These reads do not admit work. Folder walks and readiness hold no control lock (browse_api).
READ_ONLY_VERBS = frozenset({'searchPlan', 'searchReadiness', 'searchCoverage', 'itemRecord', 'recordStates', 'runItems', 'runSummary', 'organisations', 'failureReasons', 'outstandingFailures', 'outstandingReasons', 'receipt', 'receipts'})


def handle(manager, place, verb, args):
    """One verb from main. The vault must be open; a task never reaches beyond this vault's place."""
    if verb not in VERBS or not set(args) <= set(VERBS[verb]):
        raise TaskError('This is not something a task can do.')
    if place.epoch < _fences.get(place.vault_id, 0):
        raise TaskError("This vault's folders changed. Try again.")
    record_read = verb in RECORD_VERBS
    if record_read != bool(place.members) or record_read and not {folder['id'] for folder in place.folders} <= set(place.members):
        raise TaskError('This is not something a task can do.')
    if place.record is None and (verb not in ITEM_RECORD_VERBS or not place.folders or
                                 any(folder.get('placement') != 'beside' for folder in place.folders)):
        raise TaskError('The record folder is not connected.')
    try:
        with (record_store if record_read else vault_store)(place) as store:
            return getattr(TaskRuns(place, store, manager), verb)(**args)
    except VaultNotOpen as error:
        raise TaskError(str(error)) from None
    except ConflictError:
        raise TaskError('Your tasks changed on disk. Try again.') from None
    except (CorruptRecord, FutureSchema):
        raise TaskError('Your saved tasks could not be read. MultiWell has not changed them.') from None
    except (OSError, RecordError):
        raise TaskError('The record folder could not be used. Check that its disk is connected.') from None
