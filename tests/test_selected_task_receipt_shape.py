"""Damaged saved task receipts must not control an existing desktop job."""
import unittest

import test_desktop_engine as engine_tests


class SelectedTaskReceiptShapeTests(unittest.TestCase):
    run_engine = engine_tests.DesktopEngineTests.run_engine

    def test_unreadable_receipts_refuse_status_and_active_cancellation_before_side_effects(self):
        self.run_engine("""
            import json
            from threading import RLock
            from unittest.mock import Mock
            from rag_worker import desktop_task_plans as tasks
            from rag_worker.desktop_config import DesktopError

            valid = json.dumps({'runtime': 'earlier-run', 'sources': [{'id': 'generated'}],
                                'roles': ['embedding'], 'destinations': {'embedding': {'provider': 'worker'}}})
            records = [(letter * 32, value, outcome) for letter, value, outcome in [
                ('a', '{', '{}'), ('b', '[]', '{}'), ('c', valid, '[]'), ('d', valid, '{')]]
            manager = Mock(lock=RLock())
            manager.busy.return_value = True
            with database() as db:
                db.executemany("INSERT INTO selected_task_operations VALUES(?,?,'running',1,?)", records)
                db.execute("INSERT INTO selected_task_operations VALUES(?,?,'complete',1,'{}')",
                           ('e' * 32, valid))

            failures = []
            for key, _, _ in records:
                manager.job.return_value = {'task_operation_id': key}
                for verb in ('status', 'cancel'):
                    try:
                        tasks.action(manager, key, verb)
                    except DesktopError as error:
                        assert str(error) == 'Task plan changed. Review the selection and destination again.'
                    except Exception as error:
                        failures.append((key[0], verb, type(error).__name__))
                    else:
                        failures.append((key[0], verb, 'appears usable'))
            assert not failures, failures
            manager.stop.assert_not_called()
            manager.reap.assert_not_called()
            assert tasks.status('e' * 32)['catalogueIds'] == ['generated']
            with database() as db:
                saved = db.execute("SELECT operation_id,snapshot,outcome FROM selected_task_operations WHERE state='running'")
                assert {tuple(row) for row in saved} == set(records)
        """)
