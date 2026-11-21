"""Job authority and readiness regression; synthetic metadata only, no weights or media."""
import json
from pathlib import Path
import tempfile
from unittest import mock
from test_vault_search import SearchBase
from test_task_runner import VAULT
from rag_worker import desktop_jobs, task_embedding


class ReadinessTests(SearchBase):
    def setUp(self):
        super().setUp()
        self.enterContext(mock.patch.object(desktop_jobs, 'DATA', self.base_path))

    def test_other_vault_blocker_is_identified_and_completion_is_rechecked(self):
        activity = {'operation': 'task', 'vaultId': 'b' * 32, 'runId': 'c' * 32,
                    'state': 'processing', 'phase': 'items', 'completed': 2, 'queued': 5}
        with mock.patch.object(self.manager, 'activity', return_value=activity, create=True):
            ready = self.verb('searchReadiness')
            self.assertEqual(ready['blocker'], activity)
            self.assertIn('another vault', ready['blocked'])
            self.assertNotIn('c' * 8, ready['blocked'], "another vault's run id is that vault's business")
            self.assertTrue(ready['queueable'])
        self.assertEqual(self.manager.started, [])
        with mock.patch.object(self.manager, 'activity', return_value=None, create=True):
            self.assertIsNone(self.verb('searchReadiness')['blocked'])
            self.assertIsNone(self.verb('searchPlan')['blocked'])

    def test_readiness_does_not_list_sources_and_retains_package_gate(self):
        for busy in (None, {'operation': 'task', 'vaultId': 'b' * 32, 'state': 'processing', 'completed': 1, 'queued': 4}):
            with mock.patch.object(task_embedding, 'listed', side_effect=AssertionError('walked vault')), \
                    mock.patch.object(self.manager, 'activity', return_value=busy, create=True):
                self.model_state['packages_ready'] = False
                ready = self.verb('searchReadiness')
                self.assertIn('parts are missing', ready['blocked'])
                self.assertFalse(ready['queueable'], 'a missing requirement is not something to wait behind')
                with self.assertRaisesRegex(Exception, 'parts are missing'):
                    self.verb('makeSearchable')
        self.assertEqual(self.manager.started, [])
        self.assertEqual(self.verb('list'), [], 'a refused Make searchable leaves no run or task')

    def test_live_process_remains_busy_even_when_persisted_job_says_idle(self):
        manager = desktop_jobs.JobManager()
        process = mock.Mock()
        process.poll.return_value = None
        manager.process, manager.operation = process, 'import'
        with mock.patch.object(desktop_jobs, 'read_json', return_value={'state': 'idle', 'completed': 5, 'queued': 5}):
            self.assertEqual(manager.activity()['operation'], 'import')
            self.assertTrue(manager.busy())
            with self.assertRaisesRegex(Exception, 'running'):
                manager.start('task', {})
            process.poll.return_value = 0
            self.assertIsNone(manager.activity())
            self.assertFalse(manager.busy())
        process.terminate.assert_not_called()
        process.kill.assert_not_called()

    def test_plan_samples_live_authority_after_its_folder_walk(self):
        walked = False
        def listed(*_):
            nonlocal walked
            walked = True
            return []
        def activity():
            self.assertTrue(walked, 'authority sampled before walking folders')
            return None
        with mock.patch.object(task_embedding, 'listed', listed), \
                mock.patch.object(self.manager, 'activity', activity):
            self.assertIsNone(self.verb('searchPlan')['blocked'])

    def test_download_is_identified_without_reusing_an_old_task_identity(self):
        manager = desktop_jobs.JobManager()
        manager.process, manager.operation, manager.model = mock.Mock(), 'download', 'embedding'
        manager.process.poll.return_value = None
        with mock.patch.object(desktop_jobs, 'read_json', side_effect=AssertionError('old task read')):
            activity = manager.activity()
        self.assertEqual(activity['model'], 'embedding')
        self.assertIsNone(activity['runId'])
        self.assertIsNone(activity['vaultId'])


class BlockerTests(SearchBase):
    """Ticket 06: the job holding the worker is named, and Make searchable waits behind it."""

    def busy_elsewhere(self):
        self.manager.is_busy = True
        return mock.patch.object(self.manager, 'activity', create=True, return_value={
            'operation': 'task', 'vaultId': 'b' * 32, 'runId': 'c' * 32, 'taskName': 'Read scanned text', 'updatedAt': '2026-11-10T10:42:00Z',
            'state': 'processing', 'phase': 'task', 'completed': 18, 'queued': 120})

    def test_activity_names_the_task_and_its_last_update(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(desktop_jobs, 'DATA', Path(folder)):
            manager = desktop_jobs.JobManager()
            manager.claim = lambda: None
            manager.file_lock = mock.Mock(**{'fileno.return_value': 99})
            child = mock.Mock(**{'poll.return_value': None})
            with mock.patch.object(desktop_jobs.subprocess, 'Popen', return_value=child):
                manager.start('task', {'run_id': 'r' * 32, 'task_name': 'Read scanned text', 'place': {'vault_id': 'b' * 32}})
            written = json.loads((Path(folder) / desktop_jobs.JOB).read_text())
            self.assertEqual(written['task_name'], 'Read scanned text')
            activity = manager.activity()
            self.assertEqual((activity['taskName'], activity['vaultId'], activity['runId']), ('Read scanned text', 'b' * 32, 'r' * 32))
            self.assertRegex(activity['updatedAt'], r'^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$')
            for name in ('operation', 'model', 'state', 'phase', 'completed', 'queued'):
                self.assertIn(name, activity)
            (Path(folder) / desktop_jobs.JOB).unlink()
            self.assertIsNone(manager.activity()['updatedAt'], 'an unreadable time stays unknown')
            manager.process, manager.operation, manager.model = child, 'download', 'embedding'
            activity = manager.activity()
            self.assertEqual(activity['taskName'], desktop_jobs.CATALOGUE['embedding']['name'])
            self.assertIsNone(activity['updatedAt'])

    def test_the_launch_carries_the_task_name_to_the_job(self):
        task = self.verb('create', spec={'name': 'Describe', 'instruction': 'Describe it', 'model': {'source': 'fake', 'id': 'reader'},
                                         'output': {'kind': 'description'}, 'scope': {'type': 'vault'}})
        self.verb('run', taskId=task['id'])
        self.assertEqual(self.manager.started[-1]['task_name'], 'Describe')

    def test_make_searchable_queues_behind_the_job_and_never_starts_a_second(self):
        with self.busy_elsewhere():
            first = self.verb('makeSearchable')
            again = self.verb('makeSearchable')
        self.assertEqual(first['state'], 'queued')
        self.assertEqual(again['runId'], first['runId'], 'asking twice queues one run')
        self.assertEqual(self.manager.started, [], 'nothing starts while the worker is held')
        self.assertEqual(len([task for task in self.verb('list') if task['output']['kind'] == 'embedding']), 1)
        self.manager.is_busy = False
        self.assertEqual(self.verb('tick', idleSeconds=0)['started'], first['runId'])
        self.assertEqual([payload['run_id'] for payload in self.manager.started], [first['runId']])
        self.assertEqual(self.manager.started[0]['task_name'], 'Make searchable')
        self.manager.is_busy = True
        with mock.patch.object(self.manager, 'activity', create=True, return_value={'operation': 'task', 'vaultId': VAULT, 'runId': first['runId'], 'state': 'processing'}):
            self.assertEqual(self.verb('makeSearchable')['runId'], first['runId'])
            self.assertEqual(self.verb('tick', idleSeconds=0)['started'], None)
        self.assertEqual(len(self.manager.started), 1, 'never two runs at once')

    def test_the_search_run_is_the_whole_vault_task_make_searchable_uses(self):
        """Review finding 2: a queued embedding task over part of the vault is not Make searchable."""
        part = self.verb('create', spec={**task_embedding.task_spec(), 'name': 'Search the texts', 'scope': {'type': 'kind', 'kinds': ['text']}})
        with self.busy_elsewhere():
            subset = self.verb('run', taskId=part['id'])
            self.assertEqual(subset['state'], 'queued')
            for verb in ('searchReadiness', 'searchPlan'):
                self.assertIsNone(self.verb(verb)['searchRun'], f'{verb}: the subset run is not the vault search run')
            whole = self.verb('makeSearchable')
            self.assertNotEqual(whole['runId'], subset['runId'])
            for verb in ('searchReadiness', 'searchPlan'):
                seen = self.verb(verb)['searchRun']
                self.assertEqual((seen['runId'], seen['state']), (whole['runId'], 'queued'), verb)
                self.assertEqual(seen['taskId'], whole['taskId'])
