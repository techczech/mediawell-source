"""Research history and progress use a disposable SQLite database."""
import unittest
import test_desktop_engine as engine_tests


class ResearchHistoryShapeTests(unittest.TestCase):
    run_engine = engine_tests.DesktopEngineTests.run_engine

    def test_a_damaged_header_does_not_mask_readable_history(self):
        self.run_engine("""
            from rag_worker.research_storage import inspect_progress, list_results, save_result
            from rag_worker.desktop_config import DesktopError

            save_result({'id': 'research-good', 'state': 'complete', 'message': 'invented summary'}, {})
            damaged = '{"id":'
            with database() as db:
                db.execute('INSERT INTO research_operations VALUES (?,?,?,?,?)',
                           ('research-torn', 'complete', 9e9, damaged, '{}'))

            assert [r['id'] for r in list_results()] == ['research-good']
            assert inspect_progress('research-good')['message'] == 'invented summary'
            try:
                inspect_progress('research-torn')
            except DesktopError as error:
                assert str(error) == 'Research result is unavailable.'
            else:
                raise AssertionError('invalid result advertised as available')
            with database() as db:
                saved = db.execute('SELECT result FROM research_operations WHERE id=?', ('research-torn',)).fetchone()
            assert saved[0] == damaged
        """)

    def test_invalid_rows_do_not_consume_the_healthy_history_limit(self):
        self.run_engine("""
            import json
            from rag_worker.desktop_config import DesktopError
            from rag_worker.research_storage import inspect_progress, list_results, save_result

            for key in ('earlier', 'later'):
                save_result({'id': key, 'state': 'complete', 'message': key}, {})
            headers = [
                ('wrong-owner', json.dumps({'id': 'later', 'message': 'foreign'})),
                ('scalar', '42'),
                ('no-id', '{"state":"complete"}'),
            ] + [(f'broken-{i}', '{') for i in range(105)]
            with database() as db:
                db.executemany('INSERT INTO research_operations VALUES(?,?,?,?,?)', [
                    (key, 'complete', 9e9, raw, '{}') for key, raw in headers
                ])
            assert [r['id'] for r in list_results()] == ['later', 'earlier']
            assert inspect_progress('later')['message'] == 'later'
            for key, _ in headers[:3]:
                try:
                    inspect_progress(key)
                except DesktopError:
                    pass
                else:
                    raise AssertionError(f'invalid header still projects {key}')
            with database() as db:
                rows = db.execute('SELECT id,result FROM research_operations WHERE updated = 9e9')
                assert {r['id']: r['result'] for r in rows} == dict(headers)
        """)
