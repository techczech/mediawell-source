"""The runner: a task's scope worked through item by item, in one job under JobManager.

The runner admits work and the worker executes it here. A run has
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

from contextlib import contextmanager
from dataclasses import asdict, dataclass, replace
import hashlib
import json
import os
import sys
import time

from . import task_ledger as ledger
from . import read_text_consent, recognition_work, transkribus
from . import task_sources  # noqa: F401 - registers LM Studio and the external services
from .desktop_config import DesktopError
from .task_embedding import EmbedWork
from .task_input import DEFAULT_FRAME_SECONDS, check_size, item_parts
from .task_models import (
    CANNOT_READ, LEAVES, NOT_CONFIRMED, ItemFailed, ModelRef, ModelRefused, ModelRequest,
    ModelUnavailable, call_model, can_read, check_picture, item_words, model_info, model_leaves,
)
from .recognition import READ_TEXT, RecognitionPage, RecognitionResult, page_of, reading_field
from .task_scope import pick_sample, readable, resolve, scope_digest
from .task_store import OUTPUTS, TaskStore
from .vault_index import indexes
from .vault_record import ConflictError, ContainmentError, CorruptRecord, FutureSchema, Original, RecordError, RecordStore, UnsupportedKind, kind_for

GONE = "This file is no longer in the vault's folders."
NOT_READ = 'MultiWell does not read this kind of file.'
CHANGED = 'This file has changed since its record was made. Nothing was written.'
RECORD_BUSY = 'The record of this item kept changing, so nothing was written. Run the task again for it.'
REVOKED = "Access to this vault's folders changed, so this run stopped."
SEND_CHANGED = 'What this run would send changed. Run it again to see what will leave.'
ITEM_CHANGED = 'This file changed after you confirmed sending it, so it was not sent.'
TEXT_CHANGED = 'The text of this file came out differently from the text you confirmed, so it was not sent.'
PREPARE_LATE = 'Finding out what this run would send took too long, so nothing was sent.'
PLAN_BROKEN = ('MultiWell could not get ready to send, so nothing was sent and you were not asked. '
               'What failed: {step}. This is a fault in MultiWell, not in your files.')
PLAN_BROKEN_AFTER_SEND = ('MultiWell could not get ready to carry on, so this attempt sent no further pages and you were not asked. '
                          'A page sent earlier is still recorded, and Resume tries again. '
                          'What failed: {step}. This is a fault in MultiWell, not in your files.')
PREPARE_SECONDS = 1800
UNKNOWN_FAILURE = 'This item could not be done, for a reason MultiWell does not recognise. Run the task again for it.'
FAILURE_CATEGORIES = (  # in order: the first class an error is an instance of gives its sentence
    (MemoryError, 'This Mac ran out of memory on this item. Close other apps, then run the task again for it.'),
    (TimeoutError, 'This item took too long, so it was stopped. Run the task again for it.'),
    (PermissionError, 'MultiWell was not allowed to read this file.'),
    (OSError, 'This file could not be read. Check that it opens on this Mac.'),
    ((ValueError, TypeError), 'The model could not take this item. The file may be damaged, or in a form the model does not read.'),
    (RuntimeError, 'The model stopped with an error on this item. Run the task again for it.'),
)


class _Revoked(Exception):
    """The job was told to stop: nothing more is written, whatever the model just returned."""


class _Paused(Exception):
    """Pause, between two batches of a long item. What is stored stays, and the item carries on from there."""


class SendPlanBroken(Exception):
    """Getting ready to send failed in MultiWell itself, not because of one item. `step` says where, in plain words."""

    def __init__(self, step):
        super().__init__(step)
        self.step = step


@contextmanager
def _step(name):
    """One step of getting ready to send. A reason to leave one item out, a refusal or a stop passes on
    as it is. Anything else is a fault in this step: only its class name is logged."""
    try:
        yield
    except (*recognition_work.LEFT_OUT, ModelRefused, SendPlanBroken, _Paused, _Revoked):
        raise
    except Exception as error:  # noqa: BLE001 - a fault, named by its step and never counted as a left-out item
        print(f'send preparation failed: {name}: {type(error).__name__}', file=sys.stderr)
        raise SendPlanBroken(name) from None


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


@dataclass(frozen=True)
class ItemResult:
    state: str
    result: dict | None = None
    reason: str | None = None


def _do_item(store, run, row, revoked, cancelled=lambda: False, text_run=None, resumed=False, *, collecting=False):
    """One item. Returns what the ledger should say; an exception is a failure of this item, except
    the ones that stop the run."""
    candidate = run['plan']['candidates'][row['candidate']]
    if not readable(row['path']):
        raise ItemFailed(NOT_READ)
    if row['path'].split('/')[0] not in store.folders:
        raise ItemFailed(GONE)
    recognition = candidate['output']['kind'] == READ_TEXT
    if recognition and row['reason']:
        raise ItemFailed(row['reason'])
    kind = kind_for(row['path'].rsplit('/', 1)[-1])
    ref = ModelRef(**candidate['model'])
    comparison = run['plan'].get('compare_readings', False)
    leaves = model_leaves(ref)
    if recognition and kind == 'pdf' or not recognition and leaves:
        check_size(kind, row['path'], store.size_of(row['path']))
    started = time.monotonic()
    seen = store.seen(row['path'])
    speech = candidate['model'] == {'source': 'multiwell', 'id': 'transcription'}
    before = store.file_key(row['path']) if speech else None
    # A Read text row with a page number is a PDF page: its identity comes from the run's checked PDF copy.
    pdf_page = recognition and row['page'] is not None
    identity = text_run.pdf.identity(row['path']) if pdf_page else store.identify(row['path'])
    work = WORK[OUTPUTS[candidate['output']['kind']]]
    def still_ours():
        if revoked():
            raise _Revoked
        if recognition and leaves and store.seen(row['path']) != seen:
            raise ItemFailed(ITEM_CHANGED)
        if speech and before != store.file_key(row['path']):
            raise ItemFailed('This recording changed during transcription. Nothing was written.')

    def between():
        still_ours()
        if cancelled():
            raise _Paused

    def current():
        between()
        if pdf_page:
            text_run.pdf.check(identity.path)
        elif store.identify(identity.path).fingerprint != identity.fingerprint:
            raise ItemFailed('The original changed during Read text. Try again.')
        between()

    job = Job(store, identity, candidate, run['plan']['review'], run['task_id'], still_ours, between, seen, started)
    sample = run['mode'] == 'sample'
    if not recognition and not sample and work.already_done(job):
        return ItemResult('skipped')

    suffix = os.path.splitext(identity.path)[1].lower()
    send = RunSend(run['id'], 'collecting' if collecting else 'live', row,
                   _still_confirmed(store, run, row), identity.fingerprint)
    if hasattr(work, 'embed'):
        return _embedded(work, job, ref, run, send, sample, still_ours)
    parts = []

    def content():
        if not parts:
            parts.append(item_parts(store, identity, keep=not sample, frame_seconds=_frames_of(candidate), pictures='image' in model_info(ref).reads))
            if leaves:      # before anything is built from it, and before its place in the confirmation is taken
                send.counted(identity.kind, parts[0].digest)
        return parts[0]
    page = None
    active = None
    field = None
    if recognition:
        number = row['page']
        if identity.kind != ('image' if number is None else 'pdf'):
            raise ItemFailed('Choose a picture or a PDF page.')
        if row['source_revision'] not in (None, identity.fingerprint):
            if 'sample_revision' in run['plan']:
                raise ItemFailed('The original changed. Try Read text again.')
            raise ItemFailed('The PDF changed after these pages were selected. Start a new run.')
        field = reading_field(number)
        record = None if comparison else store.load(identity.path)
        if not sample and recognition_work.run_kept(record, field, run['id'], resumed=resumed):
            return ItemResult('done')
        accepted = recognition_work.active_reading(record, field)
        if not sample and (skip := _recognition_skip(run, row, identity, ref, record)):
            return ItemResult('skipped', reason=skip)
        active = accepted.get('id')
        if not sample and (cached := _transkribus_sample(run, row, identity, ref)):
            def current_sample():
                current()
                send.unchanged()
                read_text_consent.policy(run['plan']['vault_id'])

            recognition_work.keep_proposal(store, identity, run, field, cached | {'expectedActive': active},
                                           current_sample, record)
            return ItemResult('done', reason=SAMPLE_KEPT)
        page = _recognition_page(store, run, row, identity, suffix, text_run)
        if ref.source == transkribus.SOURCE:
            transkribus.checked_raster(page)
        else:
            page.read_raster()
        between()
        if comparison and ledger.comparison_page(run['id']) is None:
            ledger.save_comparison_page(run['id'], identity.fingerprint, page.prepared)
    speak = None
    if speech:
        from .timed_transcript import transcribe
        def speak(decoder):
            return transcribe(job, decoder)
    input_kind = 'image' if recognition else identity.kind
    input_suffix = ('.jpg' if page.mime == 'image/jpeg' else '.png') if page is not None else suffix
    request = ModelRequest(candidate['instruction'], candidate['output']['kind'], input_kind, input_suffix,
                           lambda: content().words, pictures=lambda: content().pictures, speech=speak, page=page)
    outcome = call_model(ref, replace(request, checkpoint=between), vault_id=run['plan']['vault_id'], send=send)
    still_ours()
    if page is not None:
        between()
        reading = outcome.result.payload
        if (not isinstance(reading, RecognitionResult) or reading.provenance.source_revision != identity.fingerprint
                or reading.provenance.raster_revision != page.raster_revision):
            raise ItemFailed('The model returned no reading.')
        state = 'complete' if reading.state == 'complete' and not outcome.result.truncated else 'incomplete'
        if state == 'complete':
            ledger.measure(ref.key, identity.kind, outcome.seconds)
        result = {'text': reading.text, 'model': outcome.info.name, 'seconds': outcome.seconds,
                  'recognition': asdict(reading.provenance), 'method': reading.method,
                  'recognitionState': state, 'layout': asdict(reading.layout) if reading.layout else None,
                  'expectedActive': active, 'page': page.page_number}
        if reading.page_xml is not None:
            result['pageXmlEvidence'] = reading.page_xml
            if sample and ref.source == transkribus.SOURCE:
                result['recognition_request'] = recognition_work.request_key(candidate)
            if reading.confidence is not None:
                result['recognition']['confidence'] = reading.confidence
        if state == 'incomplete':
            return ItemResult('incomplete', result if sample else None, 'The reading was cut off. Try another model.')

        if sample:
            current()
            return ItemResult('done', result)
        recognition_work.keep_proposal(store, identity, run, field, result, current, record)
        return ItemResult('done')
    work.accept(outcome)
    ledger.measure(ref.key, identity.kind, outcome.seconds)
    if sample:
        return ItemResult('done', {'text': outcome.result.text, 'confidence': outcome.result.confidence,
                                   'seconds': outcome.seconds, 'model': outcome.info.name, 'provider': outcome.info.provider})
    work.deliver(job, outcome)
    return ItemResult('done')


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
        return ItemResult('done')
    return ItemResult('done', {'text': f"{made['places']} places tried", 'confidence': None,
                               'seconds': made['seconds'] or 0, 'model': model_info(ref).name, 'provider': None})


def _runs_of(vault_id, task_id=None, states=None, mode=None):
    """The ledger's runs whose plan names this vault. A vault's ledger is its own index, so a run naming another vault
    is there only if the index was copied or carried over; it is never listed, settled, resumed or scheduled here."""
    return ledger.runs(task_id, states, mode, vault_id=vault_id)


def _planned_entries(store, run, halted=lambda: None, text_run=None):
    plan = run['plan']
    if plan.get('paths') is not None:
        return resolve(store, {'type': 'selection', 'paths': plan['paths']}) if plan['paths'] else []
    if plan['candidates'][0]['output']['kind'] == READ_TEXT:
        return recognition_work.targets(store, run, halted, _reason, text_run.pdf)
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
    text_run = recognition_work.read_text_run(store, run)
    collecting = ledger.send_state(run_id) == 'collecting'
    try:
        return _run_items(store, run, cancelled, update, revoked, text_run, collecting=collecting)
    finally:
        if collecting:
            ledger.set_send_state(run_id, 'collecting', 'ended')
        if text_run is not None:
            text_run.close()


def _run_items(store, run, cancelled, update, revoked, text_run, *, collecting=False):
    run_id = run['id']
    resumed = bool(run['planned'])
    if not resumed:

        def halt_planning():
            if text_run is None:
                return
            if revoked():
                raise _Revoked
            if cancelled():
                raise _Paused

        try:
            entries = _planned_entries(store, run, halt_planning, text_run)
            halt_planning()
        except (_Paused, _Revoked) as error:
            if isinstance(error, _Revoked):
                ledger.set_state(run_id, 'paused', REVOKED)
            else:
                ledger.set_state(run_id, 'stopped' if run['plan'].get('compare_readings') else 'paused', keep_comparison=True)
            update(state='idle', phase='', completed=0, queued=0)
            return
        ledger.plan_items(run_id, entries, len(run['plan']['candidates']), run['task_id'] if run['plan'].get('paths') is not None else None)
    run = ledger.run(run_id)
    ledger.set_state(run_id, 'running', run['reason'] if collecting else None)
    tally = ledger.counts(run_id)
    total = sum(tally.values())
    finished = total - tally['pending']
    pending = ledger.pending(run_id, known_jobs=collecting)
    if text_run is not None:
        text_run.pdf.plan(pending)
    cancelled_state = 'stopped' if run['plan'].get('compare_readings') else 'paused'
    for row in pending:
        if cancelled():
            ledger.set_state(run_id, cancelled_state, keep_comparison=True)
            update(state='idle', phase='', completed=finished, queued=total)  # the run says it is paused, not the job
            return
        update(state='processing', phase='task', completed=finished, queued=total)
        try:
            attempt = _do_item(store, run, row, revoked, cancelled, text_run, resumed, collecting=collecting)
            ledger.finish_item(row, attempt.state, attempt.reason, result=attempt.result)
        except _Paused:
            ledger.set_state(run_id, cancelled_state, keep_comparison=True)
            update(state='idle', phase='', completed=finished, queued=total)
            return
        except (_Revoked, read_text_consent.StopRequested):
            sent = text_run is not None and ledger.sent(run_id)
            reason = REVOKED + (' ' + read_text_consent.REMOTE_UNCONFIRMED if sent else '')
            ledger.set_state(run_id, 'paused', reason)
            update(state='idle', phase='', completed=finished, queued=total)
            return
        except (ModelRefused, ModelUnavailable) as error:
            reason = str(error)
            if text_run is not None and isinstance(error, ModelRefused) and ledger.sent(run_id):
                reason = 'Read text stopped. ' + read_text_consent.REMOTE_UNCONFIRMED
            if run['plan'].get('compare_readings'):
                ledger.finish_item(row, 'failed', reason)
            else:
                state = 'paused' if collecting else 'refused' if isinstance(error, ModelRefused) else 'waiting'
                ledger.set_state(run_id, state, reason)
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
    if collecting and ledger.counts(run_id)['pending']:
        ledger.set_state(run_id, 'paused', 'No more pages were sent. Resume to send the remaining pages.')
    else:
        ledger.set_state(run_id, 'finished')
    update(state='idle', phase='', completed=finished, queued=total)


def _recognition_skip(run, row, identity, ref, record):
    field = reading_field(row['page'])
    accepted = recognition_work.active_reading(record, field)
    force = row['page'] is not None and run['plan']['scope'].get('pages') == [row['page']]
    candidate = run['plan']['candidates'][row['candidate']]
    if not force and accepted and recognition_work.same_reading(accepted, candidate, identity, model_info(ref).recognition_version):
        return recognition_work.ALREADY_READ
    if reading_waits(record, row['page']):
        return 'A reading for this page is waiting for review.'
    return None


def reading_waits(record, page):
    """A reading of this page waits in Review: a run skips the page. The one test for it, shared with the words."""
    field = reading_field(page)
    return bool(record) and any(p.get('field') == field for p in record.pending_proposals())


# A run that keeps a completed sample's reading says so on its row; the question counts such pages apart.
SAMPLE_KEPT = 'Sample reading kept. The page was not sent again.'
KEPT_ROW = 'sample-kept'


def page_run_kind(candidate, item, record=None):
    """What Run on this page will do with a sample's page, for the words under the sample: keep the reading ('keeps'),
    send the page again ('sends'), read it again on this Mac ('reads'), or skip it because a reading of it already
    waits in Review ('waiting'). None when the sample has no complete reading or the model cannot be used. Only says
    what the run does; it decides nothing."""
    result = item.get('result') or {}
    if item.get('state') != 'done' or result.get('recognitionState') != 'complete':
        return None
    if reading_waits(record, item.get('page')):
        return 'waiting'
    ref = ModelRef(**candidate['model'])
    try:
        info = model_info(ref)
    except ModelRefused:
        return None
    if ref.source == transkribus.SOURCE:
        return 'keeps'
    return 'sends' if info.runs == LEAVES else 'reads'


def _transkribus_sample(run, row, identity, ref):
    if ref.source != transkribus.SOURCE:
        return None
    plan = run['plan']
    candidate = plan['candidates'][row['candidate']]
    found = ledger.completed_sample(plan['vault_id'], run['task_id'], identity.path, row['page'],
                                    identity.fingerprint, recognition_work.request_key(candidate), plan.get('sample_of'))
    if found is None and 'sample_of' in plan:
        raise ItemFailed('This Transkribus sample is no longer available for this page. Start a new Read text run to send it again.')
    return found


def _recognition_page(store, run, row, identity, suffix, text_run):
    if run['plan'].get('compare_readings'):
        prepared = recognition_work.comparison_page(identity, run['id'], first_side=row['candidate'] == 0)
        if prepared is not None:
            return RecognitionPage(identity.path, identity.fingerprint, lambda: prepared, row['page'])
    return page_of(store, identity, suffix, row['page'], pdf=text_run.pdf if row['page'] is not None else None)


def _page_going(store, run, row, ref, info, text_run):
    path, number = row['path'], row['page']
    if row['reason']:
        raise ItemFailed(row['reason'])
    with _step('checking the file'):
        if row['kind'] == 'pdf':
            check_size('pdf', path, store.size_of(path))
        identity = text_run.pdf.identity(path) if number is not None else store.identify(path)
    if identity.kind != ('image' if number is None else 'pdf'):
        raise ItemFailed('Choose a picture or a PDF page.')
    if row['source_revision'] not in (None, identity.fingerprint):
        raise ItemFailed(ITEM_CHANGED)
    if run['mode'] != 'sample':
        with _step('checking the readings this page already has'):
            record = store.load(path)
            if recognition_work.run_kept(record, reading_field(number), run['id'], resumed=True):
                return None
            if _recognition_skip(run, row, identity, ref, record):
                return None
            if _transkribus_sample(run, row, identity, ref):
                return KEPT_ROW
    with _step('preparing the picture of the page'):
        page = _recognition_page(store, run, row, identity, os.path.splitext(path)[1].lower(), text_run)
        if ref.source == transkribus.SOURCE:
            transkribus.checked_raster(page)
    with _step('checking where the page would go'):
        revision = read_text_consent.policy(run['plan']['vault_id'])
        origin = info.read_text_destination.origin
        if origin not in text_run.resolutions:
            text_run.resolutions[origin] = read_text_consent.resolve_destination(origin)
        scope = read_text_consent.scope_for(info, page, revision, text_run.resolutions[origin])
    if run['plan'].get('compare_readings') and ledger.comparison_page(run['id']) is None:
        with _step('keeping the sample page'):
            ledger.save_comparison_page(run['id'], identity.fingerprint, page.prepared)
    return identity, scope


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
    except recognition_work.LEFT_OUT as error:  # one item's own problem never stops the question
        raise ItemFailed(_reason(error)) from None
    except Exception as error:  # noqa: BLE001 - a fault in MultiWell is not a left-out item
        print(f'send preparation failed: reading the item: {type(error).__name__}', file=sys.stderr)
        raise SendPlanBroken('reading the item to see what would be sent') from None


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
    text_run = recognition_work.read_text_run(store, run)
    try:
        _prepare_send(store, run, cancelled, update, revoked, end, clock, text_run)
    finally:
        if text_run is not None:
            text_run.close()


def _prepare_send(store, run, cancelled, update, revoked, end, clock, text_run):
    run_id = run['id']

    def halt(reason=None):
        ledger.set_state(run_id, 'paused', reason, unless_question_ended=True)
        update(state='idle', phase='', completed=0, queued=0)
    def checkpoint():
        if cancelled() or revoked() or clock() > end:
            raise _Paused

    def broken(step):
        # Nothing is asked and nothing more is sent. A run that already spent a page slot or holds a known job stays
        # resumable, with its slots intact, so the job can still be collected.
        if any(row['sent'] or row['job_id'] for row in ledger.send_rows(run_id)):
            ledger.set_state(run_id, 'paused', PLAN_BROKEN_AFTER_SEND.format(step=step), unless_question_ended=True)
        else:
            ledger.set_state(run_id, 'stopped', PLAN_BROKEN.format(step=step), keep_comparison=True,
                             unless_question_ended=True)
        update(state='idle', phase='', completed=0, queued=0)

    if not run['planned']:
        try:
            with _step('finding the items to send'):
                entries = _planned_entries(store, run, checkpoint, text_run)
        except _Paused:
            return halt(PREPARE_LATE if clock() > end else None)
        except SendPlanBroken as error:
            return broken(error.step)
        ledger.plan_items(run_id, entries, len(run['plan']['candidates']),
                          run['task_id'] if run['plan'].get('paths') is not None else None, unless_question_ended=True)
    rows, left, kept = [], {}, 0
    pending = ledger.pending(run_id)
    if text_run is not None:
        text_run.pdf.plan(pending)
    # Read text binds each page to its own scope; other outputs bind the digest of what would leave.
    bound_as = 'page_scope' if text_run is not None else 'content_digest'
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
        if info.runs != LEAVES or text_run is not None and (READ_TEXT not in info.outputs or info.read_text_destination is None):
            continue
        try:
            with _step('checking the items to send'):
                going = (_page_going(store, run, row, ref, info, text_run) if text_run is not None
                         else _going(store, run, row, candidate, info))
        except ModelRefused as error:
            return halt(str(error))
        except SendPlanBroken as error:
            return broken(error.step)
        except recognition_work.LEFT_OUT as error:
            reason = _reason(error)
            left[reason] = left.get(reason, 0) + 1
            continue
        if going == KEPT_ROW:     # its sample reading goes to review: nothing of it is sent
            kept += 1
            continue
        if going is not None:
            rows.append({'seq': row['seq'], 'candidate': row['candidate'], 'path': row['path'], 'kind': row['kind'],
                         'source': ref.source, 'model': ref.id, 'fingerprint': going[0].fingerprint,
                         bound_as: going[1]})
    if cancelled() or revoked():    # the last read may have outlasted either: no question from late work
        return halt()
    if clock() > end:
        return halt(PREPARE_LATE)
    left_out = [{'reason': reason, 'items': count} for reason, count in sorted(left.items())]
    if kept:
        left_out.append({'reason': KEPT_ROW, 'items': kept, 'kept': True})
    ledger.prepared_send(run_id, rows, left_out)
    update(state='idle', phase='', completed=len(pending), queued=len(pending))
