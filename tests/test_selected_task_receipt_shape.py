"""Damaged saved task receipts must not control an existing desktop job."""
import unittest

import test_desktop_engine as engine_tests


class SelectedTaskReceiptShapeTests(unittest.TestCase):
    run_engine = engine_tests.DesktopEngineTests.run_engine

    def test_unreadable_receipts_refuse_status_and_cancellation_state_but_stop_the_worker(self):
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
            # Cancel still stops the task's own worker; only the state change is refused.
            assert manager.stop.call_count == len(records)
            manager.reap.assert_not_called()
            assert tasks.status('e' * 32)['catalogueIds'] == ['generated']
            with database() as db:
                saved = db.execute("SELECT operation_id,snapshot,outcome FROM selected_task_operations WHERE state='running'")
                assert {tuple(row) for row in saved} == set(records)
        """)

    def test_cancellation_keeps_the_latest_readable_worker_outcome(self):
        self.run_engine("""
            import json
            from threading import RLock
            from unittest.mock import Mock
            from rag_worker import desktop_task_plans as tasks

            key = 'a' * 32
            snapshot = json.dumps({'runtime': 'earlier-run', 'sources': [{'id': 'generated'}],
                                  'roles': ['embedding'], 'destinations': {'embedding': {'provider': 'worker'}}})
            with database() as db:
                db.execute("INSERT INTO selected_task_operations VALUES(?,?,'running',1,'{}')", (key, snapshot))
            manager = Mock(lock=RLock())
            manager.busy.return_value = True
            manager.job.return_value = {'task_operation_id': key}

            def save_before_stop_returns():
                tasks.transition(key, 'paused', completedIds=['generated'])
            manager.stop.side_effect = save_before_stop_returns
            outcome = tasks.action(manager, key, 'cancel')
            manager.stop.assert_called_once_with()
            assert outcome['state'] == 'cancelled'
            assert outcome['outcome'] == {'completedIds': ['generated']}
            assert tasks.load(key)['snapshot'] == snapshot
        """)

    def test_reconciliation_refuses_an_unreadable_outcome_saved_since_scope_check(self):
        self.run_engine("""
            from unittest.mock import patch
            from rag_worker import desktop_task_plans as tasks
            from rag_worker.desktop_config import DesktopError

            key = 'b' * 32
            with database() as db:
                db.execute("INSERT INTO selected_task_operations VALUES(?,?,'running',1,?)", (key, '{}', '{}'))
            earlier = tasks.load(key)

            def validate(_):
                with database() as db:
                    db.execute('UPDATE selected_task_operations SET outcome=? WHERE operation_id=?', ('[]', key))
                return {'index': {}, 'sources': []}
            with patch.object(tasks, 'validate', side_effect=validate):
                with patch('rag_worker.embedding_space.require_compatible'):
                    try:
                        tasks.reconcile(key, publish_state='complete', expected=earlier)
                    except DesktopError:
                        pass
                    else:
                        raise AssertionError('unreadable outcome appeared usable')
            assert tasks.load(key) == {**earlier, 'outcome': '[]'}
        """)

    def test_nested_corruption_refuses_control_without_changing_saved_state(self):
        self.run_engine("""
            import json
            from threading import RLock
            from unittest.mock import Mock
            from rag_worker import desktop_task_plans as tasks
            from rag_worker.desktop_config import DesktopError

            valid = {'runtime': 'earlier-run', 'sources': [{'id': 'generated'}],
                     'roles': ['embedding'], 'destinations': {'embedding': {'provider': 'worker'}}}
            invalid = [
                ({**valid, 'sources': [{'id': []}]}, {}),
                ({**valid, 'roles': {'embedding': True}}, {}),
                ({**valid, 'destinations': {'embedding': None}}, {}),
                (valid, {'failedIds': 'incompatible saved list'}),
            ]
            cases = [(str(i) * 32, json.dumps(snapshot), json.dumps(outcome))
                     for i, (snapshot, outcome) in enumerate(invalid, 1)]
            with database() as db:
                db.executemany("INSERT INTO selected_task_operations VALUES(?,?,'running',1,?)", cases)
            manager = Mock(lock=RLock())
            manager.busy.return_value = True
            errors = []
            for ident, _, _ in cases:
                manager.job.return_value = {'task_operation_id': ident}
                for action in ['status', 'cancel']:
                    try:
                        tasks.action(manager, ident, action)
                    except DesktopError as error:
                        assert str(error) == 'Task plan changed. Review the selection and destination again.'
                    except Exception as error:
                        errors.append((ident[0], action, type(error).__name__))
                    else:
                        errors.append((ident[0], action, 'accepted'))
            assert not errors, errors
            assert manager.stop.call_count == len(cases)
            manager.reap.assert_not_called()
            with database() as db:
                saved = db.execute("SELECT operation_id,snapshot,outcome FROM selected_task_operations WHERE state='running'")
                assert {tuple(row) for row in saved} == set(cases)
        """)
