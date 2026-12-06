"""Desktop startup recovery over disposable research catalogues."""
from textwrap import dedent
import unittest

import test_desktop_engine as engine_tests


CHECK_READINESS = """
from fastapi.testclient import TestClient
from rag_worker.api import app

with TestClient(app, base_url='http://127.0.0.1:19876',
                headers={'Authorization': 'Bearer synthetic-launch-token'}) as client:
    readiness = client.get('/api/desktop/state')
    assert (readiness.status_code, readiness.json().get('version')) == (200, 'test-version'), (
        'Desktop readiness did not report the running engine version', readiness.text)
"""


class ResearchRecoveryStorageTests(unittest.TestCase):
    run_engine = engine_tests.DesktopEngineTests.run_engine

    def check_startup(self, damaged):
        self.run_engine(f'DAMAGED = {damaged!r}\nREADINESS = {CHECK_READINESS!r}\n' + dedent("""
            import json
            from rag_worker.research_storage import inspect_result, save_result

            prior = {'id': 'research-intact', 'state': 'queued', 'message': 'invented original',
                     'claims': [{'text': 'from the intact row'}],
                     'judgements': [{'id': 'invented-reading', 'text': 'saved reading'}]}
            snapshot = {'chunks': [{'public': {'id': 'invented-span'}}]}
            deep_header = '{"id":"deep","detail":' + '[' * 100_000 + '0' + ']' * 100_000 + '}'
            if DAMAGED:
                try:
                    json.loads(deep_header)
                except RecursionError:
                    pass
                else:
                    raise AssertionError('The depth fixture did not exceed the JSON parser limit')
            bad = [
                ('research-damaged', 'running', 1, '{"id":'),
                ('deep', 'queued', 2, deep_header),
                ('scalar', 'running', 3, '"unfinished"'),
                ('array', 'queued', 4, '[]'),
                ('missing-id', 'queued', 5, '{}'),
                ('foreign', 'running', 6, json.dumps({
                    'id': prior['id'], 'claims': [{'text': 'from the foreign row'}],
                })),
                ('nonfinite', 'queued', 7, '{"id":"nonfinite","detail":NaN}'),
                ('bad-list', 'running', 8, '{"id":"bad-list","judgements":null}'),
                ('bad-item', 'queued', 9, '{"id":"bad-item","judgements":[false]}'),
                ('bad-id', 'running', 10, '{"id":"bad-id","judgements":[{"id":1}]}'),
                ('bad-encoding', 'queued', 11, json.dumps({
                    'id': 'bad-encoding', 'judgements': [{'id': 'first'}, {'id': chr(0xd800)}],
                })),
            ] if DAMAGED else []
            bad = [(*row, json.dumps({'invented_snapshot': row[0]})) for row in bad]
            with database() as db:
                db.executemany('INSERT INTO research_operations VALUES(?,?,?,?,?)', bad[:1])
            save_result(prior, snapshot)
            with database() as db:
                db.executemany('INSERT INTO research_operations VALUES(?,?,?,?,?)', bad[1:])

            try:
                exec(READINESS)
            except Exception as error:
                raise AssertionError('Desktop engine did not reach readiness') from error

            reopened = inspect_result(prior['id'])
            assert reopened['state'] == 'interrupted', reopened
            assert reopened['claims'] == prior['claims']
            assert reopened['judgements'] == prior['judgements']
            assert reopened['evidence'] == [{'id': 'invented-span'}]
            with database() as db:
                remaining = db.execute(
                    'SELECT id,state,updated,result,snapshot FROM research_operations WHERE id != ?',
                    (prior['id'],),
                )
                changed = {tuple(row) for row in remaining} ^ set(bad)
                assert not changed, ('Recovery changed rejected rows', sorted({row[0] for row in changed}))
                assert db.execute('SELECT count(*) FROM research_judgements WHERE result_id != ?',
                                  (prior['id'],)).fetchone()[0] == 0
        """))

    def test_healthy_catalogue_reaches_readiness(self):
        self.check_startup(damaged=False)

    def test_mixed_catalogue_reaches_readiness(self):
        self.check_startup(damaged=True)

    def test_database_error_still_aborts_startup(self):
        self.run_engine(f'READINESS = {CHECK_READINESS!r}\n' + dedent("""
            import sqlite3
            from rag_worker.research_storage import save_result

            save_result({'id': 'research-intact', 'state': 'queued'}, {})
            with database() as db:
                db.execute('''
                    CREATE TRIGGER refuse_recovery BEFORE UPDATE ON research_operations
                    BEGIN SELECT RAISE(ABORT, 'synthetic write refusal'); END
                ''')
                before = tuple(db.execute('SELECT * FROM research_operations').fetchone())

            try:
                exec(READINESS)
            except sqlite3.IntegrityError as error:
                assert str(error) == 'synthetic write refusal', error
            else:
                raise AssertionError('Desktop startup hid the recovery database error')

            with database() as db:
                assert tuple(db.execute('SELECT * FROM research_operations').fetchone()) == before
        """))

    def test_restart_preserves_legacy_and_split_readings(self):
        self.run_engine(f'READINESS = {CHECK_READINESS!r}\n' + dedent("""
            import json
            import subprocess
            import sys
            from rag_worker.research_storage import load_result, save_result

            legacy = {'id': 'legacy', 'state': 'running',
                      'judgements': [{'id': 'z-legacy', 'text': 'first'},
                                     {'id': 'a-legacy', 'text': 'second'}],
                      'evidence': [{'id': 'original-legacy-span', 'text': 'legacy evidence'}]}
            split = {'id': 'split', 'state': 'queued',
                     'judgements': [{'id': 'z-split', 'text': 'first'},
                                    {'id': 'a-split', 'text': 'second'}]}
            legacy_snapshot = {'chunks': [{'public': item} for item in legacy['evidence']]}
            split_snapshot = {'chunks': [
                {'public': {'id': 'original-split-span', 'text': 'split evidence'}},
            ]}
            with database() as db:
                db.execute('INSERT INTO research_operations VALUES(?,?,?,?,?)',
                           ('legacy', 'running', 1, json.dumps(legacy), json.dumps(legacy_snapshot)))
            save_result(split, split_snapshot)

            def saved_rows():
                with database() as db:
                    operations = [tuple(row) for row in db.execute(
                        'SELECT id,state,updated,result,snapshot FROM research_operations ORDER BY id')]
                    readings = [tuple(row) for row in db.execute(
                        'SELECT result_id,seq,id,value FROM research_judgements ORDER BY result_id,seq')]
                return operations, readings

            snapshots = {row[0]: row[4] for row in saved_rows()[0]}
            original = {key: load_result(key) for key in ('legacy', 'split')}

            # A fresh interpreter for each startup acquires the real desktop lease again.
            subprocess.run([sys.executable, '-c', READINESS], check=True)
            operations, readings = saved_rows()
            assert {row[0]: row[4] for row in operations} == snapshots
            assert [(row[0], row[1]) for row in operations] == [
                ('legacy', 'interrupted'), ('split', 'interrupted')]
            assert [(row[0], row[1], row[2]) for row in readings] == [
                ('legacy', 0, 'z-legacy'), ('legacy', 1, 'a-legacy'),
                ('split', 0, 'z-split'), ('split', 1, 'a-split'),
            ]
            for key, (before, original_snapshot) in original.items():
                reopened, snapshot = load_result(key)
                assert reopened['state'] == 'interrupted', reopened
                assert reopened['judgements'] == before['judgements']
                assert reopened['evidence'] == before['evidence']
                assert snapshot == original_snapshot

            subprocess.run([sys.executable, '-c', READINESS], check=True)
            assert saved_rows() == (operations, readings), 'Second startup changed saved research'
        """))
