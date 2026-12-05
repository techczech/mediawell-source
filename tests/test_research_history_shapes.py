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

    def test_full_result_reports_unavailable_without_touching_unreadable_saved_bytes(self):
        self.run_engine("""
            import json
            from fastapi import HTTPException
            from rag_worker.research_api import result
            from rag_worker.research_storage import save_result

            save_result({'id': 'good', 'state': 'complete', 'message': 'invented summary'}, {})
            damaged = [
                ('torn-header', '{"id":', '{}'),
                ('wrong-snapshot', '{"id":"wrong-snapshot"}', '[]'),
                ('broken-chunk', '{"id":"broken-chunk"}', '{"chunks":[{"public":null}]}'),
                ('broken-reading', '{"id":"broken-reading"}', '{}'),
            ]
            with database() as db:
                db.executemany('INSERT INTO research_operations VALUES(?,?,?,?,?)', [
                    (key, 'complete', 9e9, header, snapshot) for key, header, snapshot in damaged
                ])
                db.execute('INSERT INTO research_judgements VALUES(?,?,?,?)',
                           ('broken-reading', 0, 'reading', '["unreadable"]'))

            bad = []
            for key, _, _ in damaged:
                try:
                    result(key)
                except HTTPException as error:
                    assert error.status_code == 404
                    assert error.detail == 'Research result is unavailable.'
                except Exception as error:
                    bad.append((key, type(error).__name__))
                else:
                    bad.append((key, 'reported as readable'))
            assert not bad, bad
            assert result('good')[0]['message'] == 'invented summary'
            with database() as db:
                actual = db.execute('SELECT id,result,snapshot FROM research_operations WHERE updated = 9e9')
                assert {tuple(row) for row in actual} == set(damaged)
                assert db.execute('SELECT value FROM research_judgements').fetchone()[0] == '["unreadable"]'
        """)

    def test_legacy_inline_and_split_readings_remain_readable_together(self):
        self.run_engine("""
            import json
            from rag_worker.research_storage import load_result, save_result

            legacy = {'id': 'legacy', 'state': 'complete',
                      'judgements': [{'id': 'legacy-reading'}],
                      'evidence': [{'id': 'legacy-evidence'}]}
            new = {'id': 'current', 'state': 'complete',
                   'judgements': [{'id': 'current-reading'}]}
            snapshot = {'chunks': [{'public': {'id': 'current-evidence'}}]}
            with database() as db:
                from rag_worker.research_storage import migrate_research
                migrate_research(db)
                db.execute('INSERT INTO research_operations VALUES(?,?,?,?,?)',
                           ('legacy', 'complete', 0, json.dumps(legacy), '{}'))
            save_result(new, snapshot)

            legacy_result, legacy_scope = load_result('legacy')
            current_result, current_scope = load_result('current')
            assert legacy_result == legacy and legacy_scope == {}
            assert current_result['judgements'] == new['judgements']
            assert current_result['evidence'] == [{'id': 'current-evidence'}]
            assert current_scope == snapshot
        """)
