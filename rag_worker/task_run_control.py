"""Task admission, run ownership, failure recovery and scheduling."""

import hashlib
import json
import secrets

from . import polyscriptor, task_ledger as ledger
from .desktop_config import DesktopError
from .embedding_space import ask_rebuild, makes_vectors, places_status, rebuild_places
from .index_places import held as held_places
from .task_embedding import (
    REBUILD_COST, blocked as search_blocked, coverage as search_coverage,
    plan as search_plan, readiness as search_readiness, task_spec as search_task,
)
from .task_execution import REVOKED, SEND_CHANGED, RunSend, _binding, _current, _plan_of, _runs_of, _still_confirmed, page_run_kind, plan_matches
from .task_models import LEAVES, ModelRef, ModelRefused, NeedsConfirmation, model_info, model_issue, model_leaves, offers, read_text_model_label, saved_read_text_models, vault_access
from .task_records import MAX_ITEM_PATH
from .task_reports import _changed_proposals, _coalesced, _view_of
from .task_scope import coverage, listed, new_items, resolve, time_range
from .recognition import READ_TEXT
from .read_text_consent import REMOTE_UNCONFIRMED, policy
from .recognition_work import sample_target
from .task_store import TaskError, TaskStore, clean_candidate, clean_scope
from .vault_index import indexes
from .vault_record import RecordError, check_rel, kind_for

IDLE_AFTER_SECONDS = 300
MAX_CANDIDATES = 4
PAGE = 200
REBUILD_CHANGED = "This vault's search index changed since you were asked. Nothing was rebuilt."
TASK_CHANGED = 'The task changed after this run was planned.'
BUSY = 'Another task is running. Run this one when it has finished.'
MAX_RETRY = 512      # the most failed items one retry names
MAX_REASONS = 16     # the most reasons one page of failures is filtered by
RETRY_NOT_THIS_RUN = "This is not a run of this task in this vault, so nothing was retried."
READ_TEXT_RETRY = 'Start a new Read text run to try these pages again.'
RETRY_CHOOSE = 'Choose between 1 and 512 different failed items to retry. Nothing was retried.'
RETRY_NOT_FAILED = 'Only items that failed in this run can be retried. Nothing was retried.'
RETRY_BUSY = 'This task is already running or waiting to run. Retry when it has finished.'
RETRY_NOT_OUTSTANDING = 'Only items whose latest attempt by this task failed can be retried. Nothing was retried.'
RUN_NOT_THIS = "This is not a run of this task in this vault, so nothing was resumed."
RUN_GONE = 'This run no longer exists.'
RUN_NOT_RESUMABLE = 'This run has ended, so it cannot be resumed. Run the task to start again.'
INTERRUPTED = 'Work was interrupted. Run the task to carry on.'
SEND_CANCELLED = 'Cancelled. Nothing was sent.'
QUESTION_CLOSED = 'The question about sending this page closed before you answered, so nothing was sent.'
QUESTION_END_REASONS = {
    'answer': 'The question about sending this page timed out, so nothing was sent.',
    'preparation': 'Getting this page ready to send took too long, so nothing was sent.',
    'busy': 'Another question was still open, so MultiWell did not ask about sending this page.',
}
TIME_SINGLE_PAGE_TASK_QUESTIONS = True
PAGE_QUESTION_RETRIED = 'This page run has already been tried again. Open the newer run to see its state.'
MAX_OFFSET = 2 ** 63 - 1            # SQLite's largest integer: a page past it is refused before the query

# An engine restart loses the record of which nonces it gave main.
asked_here = set()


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


def _page_flag(run):
    plan = run['plan']
    if plan.get('compare_readings') or 'sample_of' in plan:
        return {'pageOnly': True}
    if not TIME_SINGLE_PAGE_TASK_QUESTIONS:
        return {}
    scope = plan['scope']
    if plan['candidates'][0]['output']['kind'] != READ_TEXT or scope['type'] != 'item':
        return {}
    single_page_task = (len(scope.get('pages', [])) == 1 or kind_for(scope['path']) == 'image'
                        or (not scope.get('pages') and run['planned'] and sum(ledger.counts(run['id']).values()) == 1))
    return {'pageOnly': True} if single_page_task else {}


class TaskRuns:
    """The verbs for one vault, for the length of one call. Nothing here runs a model."""

    def __init__(self, place, store, manager, watch, review=None):
        self.place, self.store, self.manager, self.tasks = place, store, manager, TaskStore(store)
        self._watch = watch
        self._review = review

    # -- the job
    def _holds(self, run_id):
        return self.manager.busy() and self.manager.job().get('task_run_id') == run_id

    def _settled(self, run):
        """A run that says it is going, with no job behind it, was interrupted."""
        if (run['state'] == 'asking' and run['id'] not in asked_here and _page_flag(run)
                and ledger.send_state(run['id']) == 'asked'):
            self._settle_question(run, QUESTION_CLOSED)
            return ledger.run(run['id'])
        if (run['state'] == 'stopped' and run['reason'] in (SEND_CANCELLED, QUESTION_CLOSED, *QUESTION_END_REASONS.values())
                and ledger.recover_spent_question(run['id'], run['reason'])):
            return ledger.run(run['id'])
        if run['state'] in ledger.ACTIVE and not self._holds(run['id']):
            # The worker can finish between reading this run and observing its release.
            run = ledger.run(run['id'])
            if run['state'] not in ledger.ACTIVE:
                return run
            reason = INTERRUPTED
            if any(row['page_scope'] and row['sent'] for row in ledger.send_rows(run['id'])):
                reason += ' ' + REMOTE_UNCONFIRMED
            ledger.set_send_state(run['id'], 'collecting', 'ended')
            ledger.set_state(run['id'], 'paused', reason)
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
        collecting = ledger.send_state(run_id) == 'collecting'
        if not plan_matches(run, task):
            if collecting:
                ledger.set_send_state(run_id, 'collecting', 'ended')
            else:
                ledger.drop_send(run_id)
            ledger.set_state(run_id, 'stopped', TASK_CHANGED)
            return
        try:
            # Comparison sides report readiness and refusals individually through call_model.
            if run['plan']['candidates'][0]['output']['kind'] == READ_TEXT:
                pending = {(row['seq'], row['candidate']) for row in ledger.pending(run_id, known_jobs=collecting)}
                scopes = [json.loads(row['page_scope']) for row in ledger.send_rows(run_id)
                          if row['page_scope'] and (row['seq'], row['candidate']) in pending]
                revision = policy(self.place.vault_id) if scopes else None
                if any(scope['policy'] != revision for scope in scopes):
                    raise ModelRefused(SEND_CHANGED)
            columns = () if run['plan'].get('compare_readings') else run['plan']['candidates']
            for candidate in columns:
                issue = model_issue(ModelRef(**candidate['model']), self.place.vault_id,
                                    send=RunSend(run_id, 'collecting' if collecting else 'granted'),
                                    output=candidate['output']['kind'])
                if issue:
                    if collecting:
                        ledger.set_send_state(run_id, 'collecting', 'ended')
                    ledger.set_state(run_id, 'paused' if collecting else 'waiting', issue)
                    return
        except NeedsConfirmation as error:
            if collecting:
                ledger.set_send_state(run_id, 'collecting', 'ended')
            ledger.set_state(run_id, 'paused', str(error))
            return
        except ModelRefused as error:
            if collecting:
                ledger.set_send_state(run_id, 'collecting', 'ended')
            ledger.set_state(run_id, 'paused' if collecting else 'refused', str(error))
            return
        # Page runs take their own checked input. Keep the sample usable until admission,
        # which for a remote model requires the confirmed send grant above.
        sample_id = run['plan'].get('sample_of')
        if sample_id is not None:
            ledger.drop_comparison_page(sample_id)
        if self.manager.busy():
            ledger.set_state(run_id, 'queued', 'Another task is running. This one starts next.')
            return
        ledger.set_state(run_id, 'starting', run['reason'] if collecting else None)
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
        if candidates[0]['output']['kind'] != READ_TEXT:
            return any(model_leaves(ModelRef(**entry['model'])) for entry in candidates) and not vault_access(self.place.vault_id).local_only
        for entry in candidates:
            try:
                info = model_info(ModelRef(**entry['model']))
            except ModelRefused:
                continue
            if info.read_text_destination and READ_TEXT in info.outputs and info.runs == LEAVES:
                try:
                    policy(self.place.vault_id)
                    return True
                except ModelRefused:
                    return False
        return False

    @staticmethod
    def _digest(nonce):
        return hashlib.sha256(nonce.encode()).hexdigest()

    def _prepare(self, run_id):
        """Hands the reading of what would leave to a worker, under the job path: it can be stopped,
        and it holds nothing here. One job runs at a time, so a busy engine says so."""
        self._free()
        ledger.set_send_state(run_id, 'live', 'preparing')
        ledger.set_send_state(run_id, 'granted', 'preparing')
        ledger.set_send_state(run_id, 'ended', 'preparing')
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
        return {'preparing': True, 'runId': run['id'], 'view': self._view(run)} | _page_flag(run)

    def _question(self, run, task):
        """The prepared items, as main's question. Only this holds a nonce, and it goes no further."""
        rows = ledger.send_rows(run['id'])
        nonce = secrets.token_hex(32)
        ledger.ask_send(run['id'], self._digest(nonce), _binding(run, rows))
        reading = task['output']['kind'] == READ_TEXT
        uploads = [row for row in rows if not reading or not row['sent']]
        if not uploads:    # no new upload: a known job can still need polling
            ledger.grant_send(run['id'], self._digest(nonce), _binding(run, rows))
            self._launch(run['id'])
            asked_here.discard(run['id'])
            return {'asks': False, 'view': self.status(run['id'])} | _page_flag(run)
        if _page_flag(run):
            asked_here.add(run['id'])
        sends = {}
        subject = None
        sample_of = run['plan'].get('sample_of')
        if reading:
            first = uploads[0]
            subject = {'files': len({row['path'] for row in uploads}), 'pages': len(uploads),
                       'first': {'name': first['path'].rsplit('/', 1)[-1], 'page': json.loads(first['page_scope'])['page']}}
        for row in uploads:
            if reading:
                scope = json.loads(row['page_scope'])
                connection = scope['connection']
                classes = tuple((scope.get('resolution') or {}).get('classes', ()))
                source = row['source']
                key = (scope['label'], connection['origin'], connection['model'], bool(scope['instruction']), classes, source)
                # OpenRouter chooses the host at request time. The model namespace identifies
                # the model's author, and the app has no provider routing information.
                upstream = {'upstreamProvider': None} if source == 'openrouter' else {}
                if key not in sends:
                    try:
                        name = model_info(ModelRef(source, row['model'])).name
                    except ModelRefused:
                        name = connection['model']
                    sends[key] = {'company': key[0], 'destination': key[1], 'model': key[2], 'modelName': name,
                                  'instruction': key[3], 'destinationClasses': list(classes),
                                  'source': source, 'items': 0, 'kinds': set(), **upstream}
                line = sends[key]
                line['items'] += 1
                line['kinds'].add(row['kind'])
                # Words only: a page the sample of this run already sent goes again, and the question says so.
                if sample_of and ledger.sample_sent(sample_of, row['path'], scope['page'], source, row['model']):
                    line['again'] = True
                continue
            company = model_info(ModelRef(row['source'], row['model'])).provider
            line = sends.setdefault((company, row['model']), {'company': company, 'model': row['model'], 'items': 0, 'kinds': set()})
            line['items'] += 1
            line['kinds'].add(row['kind'])
        return {'asks': True, 'runId': run['id'], 'nonce': nonce, 'taskName': task['name'], 'items': len(uploads), 'leftOut': ledger.send_left_out(run['id']),
                **({'readText': True, 'subject': subject, 'retry': ledger.retried_page(run, uploads)} if reading else {}),
                'sends': [line | {'kinds': sorted(line['kinds'])} for line in sends.values()]} | _page_flag(run)

    def _ask(self, run, task):
        ready = run['state'] == 'asking' and ledger.send_state(run['id']) in ('prepared', 'asked')
        return self._question(run, task) if ready else self._prepare(run['id'])

    def askRun(self, taskId, runId=None, sampleRunId=None):
        """Main's first step on Run. `asks` False means Run needs no question, or the run is already
        going, or there was nothing to ask about. `preparing` means a worker is finding out what
        would leave, and `askStatus` says when it knows. Nothing here reads an item. With `runId`,
        only that run of this task is resumed (a recovery view's Resume); without, a retry is never
        what Run carries on."""
        task = self.tasks.get(taskId)
        if sampleRunId is not None and (runId is not None or task['output']['kind'] != READ_TEXT):
            raise TaskError('Choose a reading from this task’s sample.')
        target = self._task_run(task, runId) if runId is not None else None
        if not self._may_send([_current(task)]):
            return {'asks': False}
        if sampleRunId is not None:
            marks = self._sample_run_marks(task, sampleRunId)
            choices = [run for run in self._runs(task['id'], mode='run') if run['plan'].get('sample_of') == sampleRunId]
        else:
            marks = {}
            choices = [target] if target else [run for run in self._runs(task['id'], mode='run') if 'sample_of' not in run['plan']]
        for run in choices:
            run = self._settled(run)
            if run['state'] == 'preparing':
                return self._preparing(run)
            ours = target is not None or not is_retry(run)
            if (run['state'] in ledger.ACTIVE or
                    (ours and run['state'] in ledger.RESUMABLE and ledger.send_state(run['id']) in ('granted', 'collecting'))):
                return {'asks': False}
            if ours and run['state'] in (*ledger.RESUMABLE, 'asking'):
                if plan_matches(run, task):
                    return self._ask(run, task)
                asked_here.discard(run['id'])
                ledger.drop_send(run['id'])
                ledger.set_state(run['id'], 'stopped', TASK_CHANGED)
            if (target and run['state'] == 'stopped' and _page_flag(run)
                    and run['reason'] in (QUESTION_CLOSED, *QUESTION_END_REASONS.values())
                    and ledger.send_state(run['id']) == 'ended' and plan_matches(run, task)):
                self._free()
                retry = ledger.retry_page_question(run['id'])
                if retry is None:
                    raise TaskError(PAGE_QUESTION_RETRIED)
                return self._prepare(retry)
        if target is not None:
            return {'asks': False}      # nothing to resume: `run` says why
        self._free()
        return self._prepare(ledger.new_run(task['id'], 'run', self._plan(task, [_current(task)]) | marks, 'preparing'))

    def askSample(self, taskId, candidates=None, sampleTarget=None):
        task = self.tasks.get(taskId)
        reading = task['output']['kind'] == READ_TEXT
        if reading and isinstance(sampleTarget, dict) and set(sampleTarget) == {'compareRunId'}:
            run, candidate = self._comparison_candidate(task, sampleTarget['compareRunId'], candidates)
            if not self._may_send([candidate]):
                return {'asks': False}
            self._free()
            # Main may have lost the reply to closing this question. A fresh request for
            # the same pending side can replace its nonce without touching the send rows.
            if run['state'] == 'asking' and ledger.send_state(run['id']) in ('prepared', 'asked'):
                pending = ledger.pending(run['id'])
                if len(pending) == 1 and run['plan']['candidates'][pending[0]['candidate']] == candidate:
                    return self._question(run, task)
            self._add_comparison(run['id'], candidate)
            return self._prepare(run['id'])
        plan = self._sample_plan(task, candidates, sampleTarget)
        if not self._may_send(plan['candidates']):
            return {'asks': False}
        self._free()
        return self._prepare(ledger.new_run(task['id'], 'sample', plan, 'preparing'))

    def _free(self):
        if self.manager.busy():
            raise TaskError(BUSY)

    def askStatus(self, runId):
        """Main's look at a preparation. `ended` means there will be no question for this run."""
        run = self._own_settled_run(runId)
        state = ledger.send_state(runId)
        if state in ('ended', 'collecting'):
            return {'ended': True, 'view': self._view(run)} | _page_flag(run)
        if run['state'] == 'preparing' or self._holds(runId):   # or its worker is on its way out
            return self._preparing(run)
        task = self._task_of(run)
        if run['state'] == 'asking' and state in ('prepared', 'asked') and plan_matches(run, task):
            return self._question(run, task)
        return {'ended': True, 'view': self._view(run)} | _page_flag(run)

    def grantSend(self, runId, nonce):
        """The person's yes, carried by main. It holds only for what they were shown: the rows are
        fixed, and each is proved again as it leaves, so nothing here reads an item."""
        run = self._own_settled_run(runId)
        digest = self._digest(nonce) if isinstance(nonce, str) else None
        if not ledger.asks_with(runId, digest):
            raise TaskError(SEND_CHANGED)
        if (not plan_matches(run, self._task_of(run))
                or not ledger.grant_send(runId, digest, _binding(run, ledger.send_rows(runId)))):
            if run['state'] == 'asking':
                self._settle_question(run, SEND_CANCELLED)
            raise TaskError(SEND_CHANGED)
        asked_here.discard(runId)
        self._launch(runId)
        return self.status(runId)

    def _settle_question(self, run, reason, *, collect=False):
        comparison = bool(run['plan'].get('compare_readings'))
        ledger.end_question(run['id'], reason, comparison=comparison, collect=collect and not comparison)
        asked_here.discard(run['id'])
        if ledger.send_state(run['id']) == 'collecting' and not self.manager.busy():
            self._launch(run['id'])

    def cancelSend(self, runId):
        """No: close the question and collect any earlier provider job."""
        run = self._own_settled_run(runId)
        if run['state'] == 'asking':
            self._settle_question(run, SEND_CANCELLED, collect=True)
        return self.status(runId)

    def endQuestion(self, runId, cause):
        if not isinstance(cause, str) or cause not in QUESTION_END_REASONS:
            raise TaskError('Choose why the page question closed.')
        run = self._own_run(runId)
        awaiting = run['state'] == 'asking' and ledger.send_state(runId) == 'asked'
        preparing = cause in ('preparation', 'busy') and run['state'] in ('preparing', 'asking')
        if _page_flag(run) and (awaiting or preparing):
            self._settle_question(run, QUESTION_END_REASONS[cause], collect=cause == 'answer')
            if preparing and self._holds(runId):
                # Record the end before signalling the worker, which may take time to stop.
                self.manager.stop()
        return {'ended': True, 'view': self.status(runId)} | _page_flag(run)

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
        current = self.tasks.list()
        saved_models = saved_read_text_models() if any(
            task['output']['kind'] == READ_TEXT and task['model']['source'] in ('polyscriptor', 'transkribus')
            for task in current) else []
        for task in current:
            task_id = task['id']
            last, retry = latest.get(task_id), paused_retries.get(task_id)
            if last is not None and last['plan'].get('vault_id') is not None:
                last = self._settled(last)
            last_view = self._view(last) if last is not None else None
            retry_view = last_view if retry is last else self._view(retry) if retry is not None else None
            if task['output']['kind'] == READ_TEXT:
                task = task | {'modelLabel': read_text_model_label(task, saved_models)}
            tasks.append(task | {'lastRun': last_view, 'pausedRetry': retry_view,
                                 'outstandingFailed': sum(row['count'] for row in ledger.outstanding_reasons(self.place.vault_id, task_id, task['label']))})
        return tasks

    def get(self, taskId):
        task = self.tasks.get(taskId)
        if task['output']['kind'] != READ_TEXT:
            return task
        saved_models = saved_read_text_models() if task['model']['source'] in ('polyscriptor', 'transkribus') else []
        return task | {'modelLabel': read_text_model_label(task, saved_models)}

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

    def run(self, taskId, runId=None, sampleRunId=None):
        """Run now, whatever the saved schedule. Carries on from where a stopped-short run got to,
        if the task is still what it planned; otherwise it gives way to a new run. A retry is never
        carried on here: Run is the task's whole scope. With `runId`, only that run of this task is
        resumed, through the same admission."""
        task = self.tasks.get(taskId)
        if sampleRunId is not None:
            if runId is not None or task['output']['kind'] != READ_TEXT:
                raise TaskError('Choose a reading from this task’s sample.')
            return self._run_sample_page(task, sampleRunId)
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
            if run['state'] in ledger.RESUMABLE and not (is_retry(run) or 'sample_of' in run['plan']):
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

    def _comparison(self, task, run_id):
        run = self._own_settled_run(run_id)
        if run['task_id'] != task['id'] or run['mode'] != 'sample' or not run['plan'].get('compare_readings'):
            raise TaskError('Choose a reading from this task’s sample.')
        return run

    def _sample_run_marks(self, task, sample_id):
        run = self._comparison(task, sample_id)
        plan = run['plan']
        if run['state'] not in ('finished', 'stopped', 'paused') or task['scope'] != plan['scope']:
            raise TaskError('Try on a sample again before running on this page.')
        chosen = next((row for row in ledger.items(sample_id) if row['state'] == 'done' and
                       all(plan['candidates'][row['candidate']][key] == task[key] for key in ('model', 'instruction'))), None)
        if chosen is None:
            raise TaskError('Choose a completed reading for this task.')
        return {'sample_of': sample_id, 'sample_target': plan['sample_target'],
                'sample_revision': chosen['result']['recognition']['source_revision']}

    def _run_sample_page(self, task, sample_id):
        marks = self._sample_run_marks(task, sample_id)
        for other in self._runs(task['id'], mode='run'):
            other = self._settled(other)
            if other['plan'].get('sample_of') == sample_id and plan_matches(other, task):
                if other['state'] in ledger.ACTIVE:
                    return self._view(other)
                if other['state'] in ledger.RESUMABLE:
                    self._launch(other['id'])
                    return self.status(other['id'])
        return self.status(self._new_run(task, marks=marks))

    def sample(self, taskId, candidates=None, sampleTarget=None):
        """Try the task on its sample. Tries are kept in the ledger, outside the record."""
        task = self.tasks.get(taskId)
        if task['output']['kind'] == READ_TEXT and isinstance(sampleTarget, dict) and set(sampleTarget) == {'compareRunId'}:
            return self._compare_sample(task, sampleTarget['compareRunId'], candidates)
        plan = self._sample_plan(task, candidates, sampleTarget)
        run_id = ledger.new_run(task['id'], 'sample', plan, 'queued')
        self._launch(run_id)
        return self.status(run_id)

    def _sample_plan(self, task, candidates, sampleTarget):
        plan = self._plan(task, self._columns(task, candidates))
        if sampleTarget is not None:
            if task['output']['kind'] != READ_TEXT:
                raise TaskError('Choose a sample from this task’s scope.')
            if isinstance(sampleTarget, dict) and sampleTarget.get('compare') is True:
                plan['compare_readings'] = True
                sampleTarget = {key: value for key, value in sampleTarget.items() if key != 'compare'}
            plan['sample_target'] = sample_target(sampleTarget)
        return plan

    def _comparison_candidate(self, task, run_id, candidates):
        run = self._comparison(task, run_id)
        if not plan_matches(run, task):
            raise TaskError(TASK_CHANGED)
        if not isinstance(candidates, list) or len(candidates) != 1:
            raise TaskError('Choose a comparison model.')
        candidate = clean_candidate(candidates[0])
        if candidate['instruction'] != run['plan']['candidates'][0]['instruction']:
            raise TaskError('Choose another model for this sample.')
        return run, _current(task) | candidate

    def _add_comparison(self, run_id, candidate):
        if not ledger.queue_comparison_candidate(run_id, candidate):
            raise TaskError('Try on a sample again before comparing another model.')

    def _compare_sample(self, task, run_id, candidates):
        run, candidate = self._comparison_candidate(task, run_id, candidates)
        self._free()
        self._add_comparison(run['id'], candidate)
        self._launch(run['id'])
        return self.status(run['id'])

    def _columns(self, task, candidates):
        if candidates is None:
            return [_current(task)]
        if task['output']['kind'] == READ_TEXT:
            raise TaskError('Try Read text with one model at a time.')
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
        return _view_of(run, ledger.counts(run['id']), ledger.sent(run['id']))

    def status(self, runId):
        return self._view(self._history_run(runId, settle=True))

    def pause(self, runId):
        """The run stops after the item it is on, and Run carries on from there."""
        run = self._own_settled_run(runId)
        if self._holds(run['id']):
            self.manager.pause()
        elif run['state'] in ('queued', 'waiting'):
            ledger.end_question(runId)
        return self.status(runId)

    def stop(self, runId, keepComparison=False):
        """The run ends. Results made so far are kept."""
        run = self._own_settled_run(runId)
        reading = run['plan']['candidates'][0]['output']['kind'] == READ_TEXT
        keep_comparison = keepComparison is True and run['plan'].get('compare_readings', False)
        if self._holds(run['id']):
            if reading:
                # Close uploads and polls while the worker still owns its HTTP session.
                ledger.set_send_state(runId, 'live', 'stopping')
            self.manager.stop()
        if run['state'] in (*ledger.ACTIVE, *ledger.RESUMABLE, 'asking'):
            ledger.set_send_state(runId, 'collecting', 'stopping')
            pending = {(row['seq'], row['candidate']) for row in ledger.pending(runId)}
            sent = [row for row in ledger.send_rows(runId) if row['page_scope'] and row['sent']
                    and (row['seq'], row['candidate']) in pending]
            job = next((row for row in sent if row['source'] == polyscriptor.SOURCE and row['job_id']), None)
            if job and polyscriptor.cancel_bound_job(self.place.vault_id, job, _still_confirmed(self.store, run, job)):
                job['job_id'] = ''
            reason = None
            if sent:
                reason = REMOTE_UNCONFIRMED if any(row['job_id'] != '' for row in sent) else (
                    'The server cancelled the job. Deletion of the uploaded page could not be confirmed.')
            asked_here.discard(runId)
            if reading:
                ledger.revoke_page_grant(runId)
            else:
                ledger.drop_send(runId)
            ledger.set_state(run['id'], 'stopped', reason, keep_comparison=keep_comparison)
        if run['plan'].get('compare_readings') and not keep_comparison:
            ledger.drop_comparison_page(runId)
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

    def _task_run(self, task, run_id, refusal=RUN_NOT_THIS, *, include_legacy=False):
        """One of this task's runs in this vault's index that works on the record."""
        run = ledger.run(run_id) if isinstance(run_id, str) else None
        owners = (self.place.vault_id, None) if include_legacy else (self.place.vault_id,)
        if run is None or run['task_id'] != task['id'] or run['mode'] != 'run' or run['plan'].get('vault_id') not in owners:
            raise TaskError(refusal)
        return run

    def _legacy_retry_paths(self, paths):
        """A legacy plan has no owner field. Only paths in this vault's checked folders can go into a retry."""
        owned = set()
        for path in paths:
            try:
                parts = check_rel(path)
            except RecordError:
                continue
            if len(parts) > 1 and parts[0] in self.store.folders:
                owned.add(path)
        return owned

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
        if task['output']['kind'] == READ_TEXT:
            raise TaskError(READ_TEXT_RETRY)
        run = self._task_run(task, runId, RETRY_NOT_THIS_RUN, include_legacy=True) if runId is not None else None
        if (not isinstance(paths, list) or not 1 <= len(paths) <= MAX_RETRY or len(set(map(str, paths))) != len(paths)
                or not all(isinstance(path, str) and 0 < len(path) <= MAX_ITEM_PATH for path in paths)):
            raise TaskError(RETRY_CHOOSE)
        selected = set(paths)
        if run is not None:
            if (ledger.failed_among(run['id'], paths) != selected
                    or (run['plan'].get('vault_id') is None and self._legacy_retry_paths(paths) != selected)):
                raise TaskError(RETRY_NOT_FAILED)
        elif ledger.outstanding_among(self.place.vault_id, task['id'], task['label'], paths,
                                      self._legacy_retry_paths(paths)) != selected:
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

    def runSummary(self, runId):
        """What a stopped-short run kept and what is left: why it is paused, how many waiting items are in a folder that
        is not connected now, how many originals changed under their proposals, and whether the run still matches its
        saved task (`compatible`, the test Run uses): a run that does not cannot be resumed, only replaced. Summaries of
        the same run asked at the same time share one comparison of the originals, the only costly part; each caller
        then reads the run's state, counts and why it stopped afresh, so a caller never gets another's older run."""
        run = self._history_run(runId)
        key = (self.place.vault_id, run['id'], self.place.epoch, tuple(sorted(self.store.folders)))
        changed = _coalesced(key, lambda: _changed_proposals(self.store, run, self._watch))
        run = ledger.run(run['id']) or run
        tally = ledger.counts(run['id'])
        folders = set(self.store.folders)
        disconnected = sum(n for folder, n in ledger.pending_folders(run['id']).items() if folder not in folders)
        summary = {'kept': tally['done'], 'pending': tally['pending'], 'failed': tally['failed'], 'incomplete': tally['incomplete'],
                   'pausedBy': self._paused_by(run), 'disconnected': disconnected,
                   'changedProposals': None if changed is None else len(changed), 'changedPaths': changed,
                   'compatible': plan_matches(run, self._task_of(run))}
        if run['plan']['candidates'][0]['output']['kind'] == READ_TEXT:
            summary['skipped'] = tally['skipped']
        return summary

    def sampleResults(self, runId):
        run = self._history_run(runId, settle=True)
        if run['mode'] != 'sample':
            raise TaskError('This run is not a sample.')
        items = ledger.items(runId)
        candidates = run['plan']['candidates']
        records = {}
        for item in items:
            if item['path'] not in records:
                try:
                    records[item['path']] = self.store.load(item['path'])
                except (RecordError, OSError):
                    records[item['path']] = None
            item['pageRun'] = page_run_kind(candidates[item['candidate']], item, records[item['path']])
            if item['result']:
                item['result'].pop('pageXmlEvidence', None)
                item['result'].pop('recognition_request', None)
        return {**self._view(run), 'candidates': run['plan']['candidates'], 'items': items}

    def coverage(self):
        return coverage(self.store, self._review, self._watch)

    # -- making the vault searchable: the runner's own task, and what a person sees before starting it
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
        vault = self.place.vault_id
        if not isinstance(nonce, str) or not indexes.rebuild_with_review_fence(
            vault, lambda: rebuild_places(vault, self._digest(nonce))
        ):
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
            if 'sample_of' not in run['plan']:
                (refused if run['state'] == 'refused' else ran).add(run['plan']['label'])
        for task in self.tasks.list():
            if task['id'] in held or task['label'] in refused:
                continue
            due, paths = self._due(task, idleSeconds, ran)
            if due:
                run_id = self._new_run(task, paths, 'schedule')
                return {'started': run_id if ledger.run(run_id)['state'] == 'starting' else None}
        return {'started': None}
