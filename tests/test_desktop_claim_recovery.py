"""Synthetic controller leases across a failed startup recovery."""
import unittest
import test_desktop_engine as engine_tests


class DesktopClaimRecoveryTests(unittest.TestCase):
    run_engine = engine_tests.DesktopEngineTests.run_engine

    def test_failed_recovery_releases_the_lease_for_another_controller(self):
        self.run_engine("""
            from unittest.mock import patch
            from rag_worker.desktop_jobs import JobManager

            failing = JobManager()
            waiter = JobManager()
            try:
                patch_name = 'rag_worker.desktop_import.cleanup_extractions'
                with patch(patch_name, side_effect=OSError('injected recovery failure')):
                    try:
                        failing.claim()
                    except OSError as error:
                        assert str(error) == 'injected recovery failure'
                    else:
                        raise AssertionError('startup recovery did not reach the test failure')

                waiter.claim()
                assert failing.file_lock is None
                assert waiter.file_lock is not None
                assert waiter.job()['state'] == 'idle'
                waiter.close()
                with patch.object(failing, 'recover', wraps=failing.recover) as retry:
                    failing.claim()
                    failing.claim()
                    retry.assert_called_once_with()
                assert failing.file_lock is not None
            finally:
                waiter.close()
                failing.close()
        """)
