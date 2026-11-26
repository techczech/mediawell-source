"""Task receipts and run summaries from the vault's ledger and records."""

import threading

from . import task_ledger as ledger, task_records
from .task_scope import listed, resolve, scope_digest
from .task_store import OUTPUTS, TaskError
from .vault_record import IndexRow, RecordError

RECEIPT_UNREADABLE = 'MultiWell could not read what this task left.'
CHANGES_CHECKED = 200      # records a run summary fingerprints again; beyond that, changed proposals are not checked
SUMMARY_BYTES = 256 * 1024 * 1024   # what one run summary may read of originals in all; past it, changes are not checked
SUMMARY_SECONDS = 10.0              # and for how long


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


def _view_of(run, tally, sent):
    return {'runId': run['id'], 'taskId': run['task_id'], 'mode': run['mode'], 'state': run['state'], 'reason': run['reason'],
            'review': run['plan']['review'], 'total': sum(tally.values()), 'done': tally['done'], 'skipped': tally['skipped'],
            'failed': tally['failed'], 'incomplete': tally['incomplete'], 'remaining': tally['pending'], 'sent': sent,
            'createdAt': run['created_at'], 'finishedAt': run['finished_at']} | (
                {'onRequest': True} if 'sample_of' in run['plan'] else {})


def _changed_proposals(store, run, watch):
    """The vault paths of originals whose proposals from this run's task no longer match them, so cannot be accepted. Only a run with
    at most CHANGES_CHECKED results is checked, each original read at most FINGERPRINT_LIMIT bytes on its own
    descriptor, and the whole check within SUMMARY_BYTES and SUMMARY_SECONDS: past any of these it is None (not
    checked). A disconnected folder is not read, and an original that cannot be read now counts as changed. The paths
    are only of originals actually checked, in path order, so a partial check names none."""
    paths = ledger.done_paths(run['id'], CHANGES_CHECKED + 1)
    if len(paths) > CHANGES_CHECKED:
        return None
    changed, spent, end = [], 0, task_records._clock() + SUMMARY_SECONDS
    for path in paths:
        watch()
        if path.split('/')[0] not in store.folders:
            continue
        try:
            record = store.load(path)
        except (RecordError, OSError):
            continue
        waiting = [p for p in record.pending_proposals() if record._task_of(p) == run['task_id']] if record else []
        if not waiting:
            continue
        if task_records._clock() > end:
            return None
        try:
            now, read = task_records._bounded_fingerprint(store, path, min(task_records.FINGERPRINT_LIMIT, SUMMARY_BYTES - spent), end)
            spent += read
        except task_records._NotChecked:
            return None
        except (RecordError, OSError):
            now = None
        if now is None or any(p.get('input_digest') != now or
                              (not p.get('recognition_run') and now != record.meta['fingerprint']) for p in waiting):
            changed.append(path)
    return changed


class TaskReceipts:
    """Read receipts within the store and access check already established by the runner."""

    def __init__(self, place, store, tasks, watch):
        self.place, self.store, self.tasks, self._watch = place, store, tasks, watch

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
                'latestRun': _view_of(latest, latest['counts'], latest['sent']) if latest else None,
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
