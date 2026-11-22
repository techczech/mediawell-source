"""Failed items by reason, and a retry of an explicit selection of them (ticket 05).

Made-up items in temporary folders and the fake model of test_task_runner; the external-model case uses the fake
servers of test_model_sources. Run with PYTHONPATH=.:tests.
"""
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_task_runner import Base, ONE, VAULT, spec, write  # noqa: E402
from test_model_sources import OPENAI, Sources  # noqa: E402
from rag_worker import task_execution, task_ledger as ledger, task_records, task_run_control, task_runner as runner  # noqa: E402
from rag_worker.task_store import TaskError  # noqa: E402
from rag_worker.vault_index import indexes  # noqa: E402

OTHER_VAULT = 'b' * 32


class Failed:
    """A task whose run failed on some items: `failing` names them, by file name. The test's own ledger reads are in
    this vault's index, never the demo's data."""

    def setUp(self):
        super().setUp()
        scope = indexes.using(VAULT)
        scope.__enter__()
        self.addCleanup(scope.__exit__, None, None, None)

    def failed_run(self, names=('a', 'b', 'c', 'd'), failing=('b', 'c', 'd'), **changes):
        for name in names:
            write(self.one, f'{name}.txt')
        self.model.fail = {f'{name}.txt'.encode() for name in failing}
        task = self.verb('create', spec=spec(**changes))
        self.verb('run', taskId=task['id'])
        status = self.work()
        self.assertEqual(status['failed'], len(failing))
        self.model.fail, self.model.seen = set(), []
        return task, status['runId']


class RetryTests(Failed, Base):
    def retry(self, task, run_id, names):
        return self.verb('retryItems', taskId=task['id'], runId=run_id, paths=[f'{ONE}/{name}.txt' for name in names])

    def test_the_new_run_plans_exactly_the_chosen_paths_and_keeps_the_rest(self):
        task, run_id = self.failed_run()
        view = self.retry(task, run_id, ['d', 'b'])
        self.assertNotEqual(view['runId'], run_id)
        self.assertEqual((view['mode'], view['taskId']), ('run', task['id']))
        status = self.work(view['runId'])
        self.assertEqual(sorted(row['path'] for row in ledger.items(view['runId'])), [f'{ONE}/b.txt', f'{ONE}/d.txt'])
        self.assertEqual(sorted(self.model.seen), [b'b.txt', b'd.txt'], 'only the chosen items were asked')
        self.assertEqual((status['state'], status['done'], status['failed'], status['total']), ('finished', 2, 0, 2))
        # The earlier run is unchanged: its failed rows stay, and the item that was done keeps its result.
        self.assertEqual(ledger.counts(run_id)['failed'], 3)
        self.assertEqual(len(self.store().load(f'{ONE}/a.txt').pending_proposals()), 1)

    def test_an_item_already_done_is_skipped(self):
        task, run_id = self.failed_run()
        self.work(self.retry(task, run_id, ['b'])['runId'])
        self.model.seen = []
        status = self.work(self.retry(task, run_id, ['b', 'c'])['runId'])
        self.assertEqual((status['skipped'], status['done']), (1, 1))
        self.assertEqual(self.model.seen, [b'c.txt'], 'the item whose record has the result asks no model')

    def test_refuses_paths_that_did_not_fail_in_that_run(self):
        task, run_id = self.failed_run()
        for names in (['a'], ['b', 'a'], ['missing'], ['b', 'elsewhere/../b']):
            with self.assertRaisesRegex(TaskError, 'Only items that failed in this run'):
                self.retry(task, run_id, names)
        self.assertEqual(len(ledger.runs(task['id'])), 1, 'nothing was planned')

    def test_refuses_another_tasks_run_a_sample_and_another_vaults_run(self):
        task, run_id = self.failed_run()
        other = self.verb('create', spec=spec(name='Other'))
        with self.assertRaisesRegex(TaskError, 'not a run of this task'):
            self.retry(other, run_id, ['b'])
        sample = self.verb('sample', taskId=task['id'])
        with self.assertRaisesRegex(TaskError, 'not a run of this task'):
            self.retry(task, sample['runId'], ['b'])
        # A run that names another vault in its plan, and a run in another vault's own index.
        forged = ledger.new_run(task['id'], 'run', ledger.run(run_id)['plan'] | {'vault_id': OTHER_VAULT}, 'finished')
        with self.assertRaisesRegex(TaskError, 'not a run of this task'):
            self.retry(task, forged, ['b'])
        plan = ledger.run(run_id)['plan'] | {'vault_id': OTHER_VAULT}
        indexes.open(OTHER_VAULT)
        self.addCleanup(indexes.close, OTHER_VAULT)
        with indexes.using(OTHER_VAULT):
            elsewhere = ledger.new_run(task['id'], 'run', plan, 'finished')
        with self.assertRaisesRegex(TaskError, 'not a run of this task'):
            self.retry(task, elsewhere, ['b'])
        for run in (7, ['run'], '0' * 32):     # None is the task's outstanding failures (OutstandingTests)
            with self.assertRaisesRegex(TaskError, 'not a run of this task'):
                self.verb('retryItems', taskId=task['id'], runId=run, paths=[f'{ONE}/b.txt'])

    def test_refuses_while_a_run_of_this_task_is_going_or_waiting(self):
        task, run_id = self.failed_run()
        self.manager.is_busy = True     # another job holds the worker, so a new run of this task waits its turn
        queued = self.verb('run', taskId=task['id'])
        self.assertEqual(queued['state'], 'queued')
        with self.assertRaisesRegex(TaskError, 'already running or waiting'):
            self.retry(task, run_id, ['b'])
        self.verb('stop', runId=queued['runId'])
        self.manager.is_busy = False
        started = self.retry(task, run_id, ['b'])
        self.assertEqual(self.manager.started[-1]['run_id'], started['runId'], 'admitted like any run')
        self.manager.is_busy = True     # the worker now holds that retry
        ledger.set_state(started['runId'], 'running')
        with self.assertRaisesRegex(TaskError, 'already running or waiting'):
            self.retry(task, run_id, ['c'])

    def test_refuses_too_many_duplicates_none_and_malformed_paths(self):
        task, run_id = self.failed_run()
        many = [f'{ONE}/{n}.txt' for n in range(task_run_control.MAX_RETRY + 1)]
        for paths in ([], many, [f'{ONE}/b.txt', f'{ONE}/b.txt'], f'{ONE}/b.txt', [None], [''], [7], ['x' * (task_records.MAX_ITEM_PATH + 1)]):
            with self.assertRaisesRegex(TaskError, 'Choose between 1 and 512'):
                self.verb('retryItems', taskId=task['id'], runId=run_id, paths=paths)
        self.assertEqual(len(ledger.runs(task['id'])), 1)

    def test_the_most_a_retry_names_is_512(self):
        names = [f'{n:03}' for n in range(task_run_control.MAX_RETRY)]
        task, run_id = self.failed_run(names=names, failing=names)
        view = self.retry(task, run_id, names)
        self.assertEqual(view['total'], 0, 'planned by the worker')
        self.assertEqual(self.work(view['runId'])['total'], task_run_control.MAX_RETRY)

    def test_ask_retry_needs_no_question_for_a_model_on_this_mac_and_checks_the_same(self):
        task, run_id = self.failed_run()
        self.assertEqual(self.verb('askRetry', taskId=task['id'], runId=run_id, paths=[f'{ONE}/b.txt']), {'asks': False})
        with self.assertRaisesRegex(TaskError, 'Only items that failed'):
            self.verb('askRetry', taskId=task['id'], runId=run_id, paths=[f'{ONE}/a.txt'])
        self.assertEqual(len(ledger.runs(task['id'])), 1)


class ReasonTests(Failed, Base):
    def test_reasons_are_counted_and_filter_the_list(self):
        task, run_id = self.failed_run()
        rows = ledger.failures(run_id, 10, 0)
        self.assertEqual([row['kind'] for row in rows], ['text'] * 3)
        # Give the rows other reasons, as an engine of another version would have written.
        with indexes.using(VAULT):
            ledger.finish_item(ledger.items(run_id)[2] | {'run_id': run_id}, 'failed', task_execution.UNKNOWN_FAILURE)
            ledger.finish_item(ledger.items(run_id)[3] | {'run_id': run_id}, 'failed', None)
        reasons = self.verb('failureReasons', runId=run_id)
        self.assertEqual(sorted(reasons, key=lambda row: str(row['reason'])), sorted([
            {'reason': 'The model could not read this one.', 'count': 1}, {'reason': task_execution.UNKNOWN_FAILURE, 'count': 1}, {'reason': None, 'count': 1}],
            key=lambda row: str(row['reason'])))
        names = lambda reason: [row['path'].rsplit('/', 1)[-1] for row in self.verb('failures', runId=run_id, reason=reason)['failures']]
        self.assertEqual(names('The model could not read this one.'), ['b.txt'])
        self.assertEqual(names(task_execution.UNKNOWN_FAILURE), ['c.txt'])
        self.assertEqual(names(None), ['d.txt'])
        self.assertEqual(names([task_execution.UNKNOWN_FAILURE, None]), ['c.txt', 'd.txt'])
        self.assertEqual(names('Something no item said.'), [])
        self.assertEqual(len(self.verb('failures', runId=run_id)['failures']), 3, 'no filter: every failed item')
        for bad in ([], [7], ['x'] * (task_run_control.MAX_REASONS + 1), {'reason': 'x'}, 'x' * 2001):
            with self.assertRaisesRegex(TaskError, 'Choose a reason'):
                self.verb('failures', runId=run_id, reason=bad)

    def test_failure_reasons_is_a_read_that_settles_nothing(self):
        self.assertIn('failureReasons', runner.READ_ONLY_VERBS)
        task, run_id = self.failed_run()
        ledger_state = ledger.run(run_id)['state']
        with indexes.using(VAULT):
            ledger.set_state(run_id, 'running')     # says it is going, with no job behind it
        self.verb('failureReasons', runId=run_id)
        with indexes.using(VAULT):
            self.assertEqual(ledger.run(run_id)['state'], 'running', 'a read does not settle the run')
        self.assertEqual(ledger_state, 'finished')
        with self.assertRaisesRegex(TaskError, 'no longer exists'):
            self.verb('failureReasons', runId='0' * 32)

    def test_per_run_failure_offset_is_bounded_before_querying_sqlite(self):
        _, run_id = self.failed_run()
        last = (1 << 63) - 1
        self.assertEqual(self.verb('failures', runId=run_id, offset=last), {'failures': []})
        with self.assertRaisesRegex(TaskError, 'Choose a page'):
            self.verb('failures', runId=run_id, offset=last + 1)


class OutstandingTests(Failed, Base):
    """A task's outstanding failures: items whose latest attempt by the task, at its current instructions, failed."""

    def outstanding(self, task, **args):
        return sorted(row['path'].rsplit('/', 1)[-1] for row in self.verb('outstandingFailures', taskId=task['id'], **args)['failures'])

    def counted(self, task):
        return next(row for row in self.verb('list') if row['id'] == task['id'])['outstandingFailed']

    def test_failures_stay_reachable_after_a_retry_and_clear_once_done(self):
        task, run_id = self.failed_run()
        self.model.fail = {b'd.txt'}
        retry = self.verb('retryItems', taskId=task['id'], runId=None, paths=[f'{ONE}/b.txt', f'{ONE}/d.txt'])
        self.assertIsNone(ledger.run(retry['runId'])['plan']['retry_of'], 'marked as a retry of the outstanding failures')
        self.work(retry['runId'])
        listed = next(row for row in self.verb('list') if row['id'] == task['id'])
        self.assertEqual(listed['lastRun']['runId'], retry['runId'])
        self.assertEqual((listed['lastRun']['failed'], listed['outstandingFailed']), (1, 2), 'c of the first run and d of the retry')
        self.assertEqual(self.outstanding(task), ['c.txt', 'd.txt'])
        self.assertEqual(self.verb('outstandingReasons', taskId=task['id']), [{'reason': 'The model could not read this one.', 'count': 2}])
        self.assertEqual(self.outstanding(task, reason='Something else.'), [])
        self.assertEqual(self.outstanding(task, reason=['The model could not read this one.']), ['c.txt', 'd.txt'])
        # The run's own list is unchanged: the running and recovery views read it.
        self.assertEqual(len(self.verb('failures', runId=run_id)['failures']), 3)
        self.model.fail = set()
        self.verb('run', taskId=task['id'])
        self.work()
        self.assertEqual((self.outstanding(task), self.counted(task)), ([], 0), 'a later run of the whole scope did them')

    def test_the_latest_attempt_is_the_one_made_last_not_the_newest_run(self):
        # Review finding (Sol, P2): an older run resumed after a newer retry decides, because it attempted x last.
        task, first = self.failed_run(names=('a', 'x'), failing=('x',))
        whole = self.verb('run', taskId=task['id'])['runId']
        checks = iter([False, True])         # a is looked at, then the run is paused before x
        self.work(whole, cancelled=lambda: next(checks, True))
        self.assertEqual(ledger.run(whole)['state'], 'paused')
        self.model.fail = {b'x.txt'}
        retry = self.verb('retryItems', taskId=task['id'], runId=None, paths=[f'{ONE}/x.txt'])['runId']
        self.assertEqual(self.work(retry)['failed'], 1)
        self.assertEqual(self.outstanding(task), ['x.txt'])
        self.model.fail = set()
        self.verb('run', taskId=task['id'], runId=whole)
        self.assertEqual(self.work(whole)['done'], 1, 'the older run, resumed, did x')
        self.assertEqual((self.outstanding(task), self.counted(task)), ([], 0), 'x was done after it failed')
        with self.assertRaisesRegex(TaskError, 'latest attempt by this task failed'):
            self.verb('retryItems', taskId=task['id'], runId=None, paths=[f'{ONE}/x.txt'])

    def test_a_ledger_from_before_attempt_order_opens_and_keeps_run_order(self):
        from rag_worker.storage import database
        indexes.open(OTHER_VAULT)
        self.addCleanup(indexes.close, OTHER_VAULT)
        plan = json.dumps({'vault_id': OTHER_VAULT, 'label': 't.1'})
        with indexes.using(OTHER_VAULT), database() as db:     # the tables as an earlier MultiWell made them
            db.execute('CREATE TABLE task_runs (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, mode TEXT NOT NULL, state TEXT NOT NULL, reason TEXT, plan TEXT NOT NULL, planned INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, finished_at TEXT)')
            db.execute("CREATE TABLE task_run_items (run_id TEXT NOT NULL REFERENCES task_runs(id), seq INTEGER NOT NULL, candidate INTEGER NOT NULL, path TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', reason TEXT, result TEXT, PRIMARY KEY (run_id, seq, candidate))")
            for run_id, state in (('old', 'failed'), ('new', 'done')):
                db.execute("INSERT INTO task_runs VALUES(?, 't', 'run', 'finished', NULL, ?, 1, '2026-11-01', NULL)", (run_id, plan))
                db.execute("INSERT INTO task_run_items VALUES(?, 0, 0, 'f/x.txt', 'text', ?, NULL, NULL)", (run_id, state))
            db.execute("INSERT INTO task_runs VALUES('later', 't', 'run', 'finished', NULL, ?, 1, '2026-11-02', NULL)", (plan,))
            db.execute("INSERT INTO task_run_items VALUES('later', 0, 0, 'f/y.txt', 'text', 'failed', 'Gone.', NULL)")
        with indexes.using(OTHER_VAULT):
            self.assertEqual([row['path'] for row in ledger.outstanding_failures(OTHER_VAULT, 't', 't.1', 10, 0)], ['f/y.txt'], 'backfilled in run order')
            ledger.finish_item({'run_id': 'old', 'seq': 0, 'candidate': 0}, 'failed', 'Again.')
            self.assertEqual(sorted(row['path'] for row in ledger.outstanding_failures(OTHER_VAULT, 't', 't.1', 10, 0)), ['f/x.txt', 'f/y.txt'], 'a new attempt comes after every old one')

    def test_an_older_instruction_version_does_not_count(self):
        task, run_id = self.failed_run()
        self.assertEqual(self.counted(task), 3)
        self.verb('edit', taskId=task['id'], changes={'instruction': 'Describe it again'})
        self.assertEqual((self.outstanding(task), self.counted(task)), ([], 0))
        with self.assertRaisesRegex(TaskError, 'latest attempt by this task failed'):
            self.verb('retryItems', taskId=task['id'], runId=None, paths=[f'{ONE}/b.txt'])

    def test_a_retry_of_outstanding_failures_refuses_anything_else(self):
        task, run_id = self.failed_run()
        self.work(self.verb('retryItems', taskId=task['id'], runId=None, paths=[f'{ONE}/b.txt'])['runId'])
        for names in (['a'], ['b'], ['c', 'b'], ['missing']):
            with self.assertRaisesRegex(TaskError, 'latest attempt by this task failed'):
                self.verb('retryItems', taskId=task['id'], runId=None, paths=[f'{ONE}/{name}.txt' for name in names])
        other = self.verb('create', spec=spec(name='Other'))
        with self.assertRaisesRegex(TaskError, 'latest attempt by this task failed'):
            self.verb('retryItems', taskId=other['id'], runId=None, paths=[f'{ONE}/c.txt'])
        view = self.verb('retryItems', taskId=task['id'], runId=None, paths=[f'{ONE}/d.txt', f'{ONE}/c.txt'])
        self.assertEqual(self.work(view['runId'])['done'], 2)

    def test_outstanding_failures_come_a_page_at_a_time_and_are_read_only(self):
        self.assertLessEqual({'outstandingFailures', 'outstandingReasons'}, runner.READ_ONLY_VERBS)
        names = [f'{n:03}' for n in range(task_run_control.PAGE + 1)]
        task, run_id = self.failed_run(names=names, failing=names)
        self.assertEqual(len(self.verb('outstandingFailures', taskId=task['id'])['failures']), task_run_control.PAGE)
        self.assertEqual(self.outstanding(task, offset=task_run_control.PAGE), [f'{task_run_control.PAGE:03}.txt'])
        for bad in ({'offset': -1}, {'offset': '1'}, {'reason': []}):
            with self.assertRaises(TaskError):
                self.verb('outstandingFailures', taskId=task['id'], **bad)

    def test_outstanding_failure_offset_is_bounded_before_querying_sqlite(self):
        task, _ = self.failed_run()
        last = (1 << 63) - 1
        self.assertEqual(self.verb('outstandingFailures', taskId=task['id'], offset=last), {'failures': []})
        with self.assertRaisesRegex(TaskError, 'Choose a page'):
            self.verb('outstandingFailures', taskId=task['id'], offset=last + 1)


class RunTheWholeScopeTests(Failed, Base):
    """Run is the task's whole scope; a retry resumes only from its own run (a recovery view's Resume)."""

    def paused_retry(self):
        task, run_id = self.failed_run()
        self.manager.is_busy = True     # another job holds the worker, so the retry waits
        retry = self.verb('retryItems', taskId=task['id'], runId=run_id, paths=[f'{ONE}/b.txt'])
        self.manager.is_busy = False
        self.verb('pause', runId=retry['runId'])
        self.assertEqual(ledger.run(retry['runId'])['plan']['retry_of'], run_id)
        self.assertEqual(ledger.run(retry['runId'])['state'], 'paused')
        return task, run_id, retry['runId']

    def test_run_never_resumes_a_retry(self):
        task, run_id, retry = self.paused_retry()
        started = self.verb('run', taskId=task['id'])
        self.assertNotIn(started['runId'], (run_id, retry))
        plan = ledger.run(started['runId'])['plan']
        self.assertTrue(plan['paths'] is None and not task_run_control.is_retry(ledger.run(started['runId'])), 'the whole scope')
        self.assertEqual(ledger.run(retry)['state'], 'paused', 'the retry waits for its own Resume')
        self.assertEqual(self.work(started['runId'])['total'], 4)

    def test_resume_with_its_run_carries_on_the_retry_and_nothing_else(self):
        task, run_id, retry = self.paused_retry()
        resumed = self.verb('run', taskId=task['id'], runId=retry)
        self.assertEqual((resumed['runId'], self.manager.started[-1]['run_id']), (retry, retry))
        self.assertEqual(self.work(retry)['total'], 1)
        with self.assertRaisesRegex(TaskError, 'cannot be resumed'):
            self.verb('run', taskId=task['id'], runId=retry)
        with self.assertRaisesRegex(TaskError, 'cannot be resumed'):
            self.verb('run', taskId=task['id'], runId=run_id)

    def test_recovery_can_find_the_paused_retry_after_a_new_full_run(self):
        task, _, retry = self.paused_retry()
        self.model.fail = {b'b.txt'}
        full = self.verb('run', taskId=task['id'])['runId']
        current = self.verb('list')[0]
        self.assertEqual(current['lastRun']['runId'], full)
        self.assertEqual(current.get('pausedRetry', {}).get('runId'), retry)
        self.work(full)

        row = self.verb('list')[0]
        self.assertEqual(row['lastRun']['runId'], full)
        recovered = row['pausedRetry']['runId']
        self.assertEqual(recovered, retry)
        self.assertEqual(self.verb('runSummary', runId=recovered)['pausedBy'], 'person')
        self.model.fail = set()
        self.assertEqual(self.verb('run', taskId=task['id'], runId=recovered)['runId'], retry)
        finished = self.work(recovered)
        self.assertEqual((finished['total'], finished['done']), (1, 1))
        self.assertIsNone(self.verb('list')[0]['pausedRetry'])

    def test_resume_refuses_a_run_that_is_not_this_tasks(self):
        task, run_id, retry = self.paused_retry()
        other = self.verb('create', spec=spec(name='Other'))
        sample = self.verb('sample', taskId=task['id'])
        for who, run in ((other, retry), (task, sample['runId']), (task, '0' * 32), (task, 7)):
            for verb in ('run', 'askRun'):
                with self.assertRaisesRegex(TaskError, 'not a run of this task'):
                    self.verb(verb, taskId=who['id'], runId=run)
        self.assertEqual(ledger.run(retry)['state'], 'paused')


class ExternalRetryTests(Failed, Sources):
    """A retry with a model outside this Mac is asked about like any run, and sends only the chosen items."""

    def test_a_retry_that_sends_is_prepared_for_the_question_and_sends_only_the_chosen(self):
        task, run_id = self.failed_run()
        self.verb('edit', taskId=task['id'], changes={'model': OPENAI})
        self.open_vault()
        chosen = [f'{ONE}/b.txt', f'{ONE}/d.txt']
        answer = self.verb('askRetry', taskId=task['id'], runId=run_id, paths=chosen)
        asked = self.prepared(answer)
        self.assertEqual((asked['asks'], asked['items']), (True, 2))
        self.assertEqual(sorted(row['path'] for row in ledger.items(asked['runId'])), chosen)
        self.confirm(asked)
        status = self.work(asked['runId'])
        self.assertEqual((status['sent'], len(self.sends())), (2, 2))

    def test_run_asks_about_the_whole_scope_and_resume_about_the_retry(self):
        task, run_id = self.failed_run()
        self.verb('edit', taskId=task['id'], changes={'model': OPENAI})
        self.open_vault()
        retry = self.prepared(self.verb('askRetry', taskId=task['id'], runId=run_id, paths=[f'{ONE}/b.txt']))
        self.assertTrue(retry['asks'])
        whole = self.verb('askRun', taskId=task['id'])
        self.assertTrue(whole['preparing'])
        self.assertNotEqual(whole['runId'], retry['runId'], 'Run does not answer the question of the retry')
        self.assertFalse(task_run_control.is_retry(ledger.run(whole['runId'])))
        again = self.verb('askRun', taskId=task['id'], runId=retry['runId'])
        self.assertEqual((again['asks'], again['runId'], again['items']), (True, retry['runId'], 1), "Resume asks about the retry's own item")
        self.assertEqual(self.provider.connections, 0)

    def test_local_only_still_refuses_a_retry(self):
        task, run_id = self.failed_run()
        self.verb('edit', taskId=task['id'], changes={'model': OPENAI})
        self.main.keys['openai'] = 'sk-made-up-marker-7f3a9c'
        self.assertEqual(self.verb('askRetry', taskId=task['id'], runId=run_id, paths=[f'{ONE}/b.txt']), {'asks': False})
        self.assertEqual(self.verb('retryItems', taskId=task['id'], runId=run_id, paths=[f'{ONE}/b.txt'])['state'], 'refused')
        self.assertEqual(self.provider.connections, 0)


if __name__ == '__main__':
    unittest.main()
