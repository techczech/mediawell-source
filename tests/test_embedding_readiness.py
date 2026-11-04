"""Job authority and readiness regression; synthetic metadata only, no weights or media."""
from unittest import mock
from test_vault_search import SearchBase
from rag_worker import desktop_jobs, task_embedding


class ReadinessTests(SearchBase):
    def test_other_vault_blocker_is_identified_and_completion_is_rechecked(self):
        activity = {'operation': 'task', 'vaultId': 'b' * 32, 'runId': 'c' * 32,
                    'state': 'processing', 'phase': 'items', 'completed': 2, 'queued': 5}
        with mock.patch.object(self.manager, 'activity', return_value=activity, create=True):
            ready = self.verb('searchReadiness')
            self.assertEqual(ready['blocker'], activity)
            self.assertIn('another vault', ready['blocked'])
            with self.assertRaisesRegex(Exception, 'another vault'):
                self.verb('makeSearchable')
        self.assertEqual(self.manager.started, [])
        with mock.patch.object(self.manager, 'activity', return_value=None, create=True):
            self.assertIsNone(self.verb('searchReadiness')['blocked'])
            self.assertIsNone(self.verb('searchPlan')['blocked'])

    def test_readiness_does_not_list_sources_and_retains_package_gate(self):
        with mock.patch.object(task_embedding, 'listed', side_effect=AssertionError('walked vault')), \
                mock.patch.object(self.manager, 'activity', return_value=None, create=True):
            self.model_state['packages_ready'] = False
            self.assertIn('parts are missing', self.verb('searchReadiness')['blocked'])
            with self.assertRaisesRegex(Exception, 'parts are missing'):
                self.verb('makeSearchable')
        self.assertEqual(self.manager.started, [])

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
