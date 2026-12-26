"""Tasks and the runner. Made-up items in temporary folders and a fake model; no real model runs.

Most tests call the runner's own loop. `test_through_job_manager` starts the real worker through
JobManager, with the fake model planted by a temporary `sitecustomize`, since nothing in the app
may offer a way to name one.
"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import textwrap
import threading
import time
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from rag_worker import task_execution, task_ledger as ledger, task_models, task_records, task_reports, task_run_control, task_runner as runner, task_scope, vault_record  # noqa: E402
from rag_worker.checked_media import bundled_ffmpeg  # noqa: E402
from rag_worker.desktop_config import DesktopError  # noqa: E402
from rag_worker.source_handles import SourceRefused  # noqa: E402
from rag_worker.storage import database  # noqa: E402
from rag_worker.task_models import THIS_MAC, ItemFailed, ModelInfo, ModelRef, ModelResult, ModelUnavailable  # noqa: E402
from rag_worker.task_execution import run_items  # noqa: E402
from rag_worker.task_run_control import TaskRuns  # noqa: E402
from rag_worker.task_runner import Place, handle, vault_store  # noqa: E402
from rag_worker.task_store import TaskError  # noqa: E402
from rag_worker.vault_index import VaultIndexes, indexes  # noqa: E402
from rag_worker.vault_record import RecordStore  # noqa: E402

ROOT = Path(__file__).parents[1]
VAULT, ONE, TWO = 'a' * 32, '1' * 32, '2' * 32
FAKE = {'source': 'fake', 'id': 'reader'}
ALL_KINDS = frozenset({'text', 'pdf', 'document', 'image', 'audio', 'video'})


class FakeModel:
    def __init__(self, runs=THIS_MAC, provider=None, reads=ALL_KINDS):
        self.runs, self.provider, self.reads = runs, provider, reads
        self.seen, self.fail, self.issue, self.stop_after = [], set(), None, None
        self.seconds = iter(())

    def info(self, ref):
        return ModelInfo('Fake reader', self.reads, self.runs, self.provider)

    def ready(self, ref):
        return self.issue

    def call(self, ref, request):
        data = request.read()
        self.seen.append(data)
        if data in self.fail:
            raise ItemFailed('The model could not read this one.')
        if self.stop_after is not None and len(self.seen) >= self.stop_after:
            self.issue = 'Fake reader is not on this Mac.'
        return ModelResult(f'{request.instruction}: {data.decode("utf-8", "replace")}', confidence=.9)


class FakeManager:
    """JobManager's surface. A started job runs when the test says."""

    def __init__(self):
        self.started, self.is_busy = [], False

    def busy(self):
        return self.is_busy

    def job(self):
        return {'task_run_id': self.started[-1]['run_id'] if self.is_busy else None}

    def activity(self):
        return {'operation': 'task'} if self.is_busy else None

    def start(self, operation, payload):
        assert operation == 'task'
        self.started.append(payload)

    def pause(self):
        pass

    def stop(self):
        self.is_busy = False


def write(folder, rel, data=None, age=600):
    path = folder / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes((rel if data is None else data).encode() if not isinstance(data, bytes) else data)
    when = time.time() - age
    os.utime(path, (when, when))
    return path


def heic(png=None):
    """A real HEIC picture, made by macOS's sips from a tiny PNG in a temporary folder."""
    from PIL import Image
    with tempfile.TemporaryDirectory() as folder:
        Image.new('RGB', (16, 12), 'navy').save(f'{folder}/a.png')
        subprocess.run(['/usr/bin/sips', '-s', 'format', 'heic', f'{folder}/a.png', '--out', f'{folder}/a.heic'], check=True, capture_output=True)
        data = Path(f'{folder}/a.heic').read_bytes()
    assert data[4:12] == b'ftypheic', 'sips made a HEIC'
    return data


HAS_SIPS = os.path.isfile(task_models.SIPS)


def spec(**changes):
    return {'name': 'Describe', 'instruction': 'Describe it', 'model': FAKE, 'output': {'kind': 'description'},
            'scope': {'type': 'vault'}} | changes


class Base(unittest.TestCase):
    def setUp(self):
        self.base = tempfile.TemporaryDirectory()
        self.addCleanup(self.base.cleanup)
        base = Path(self.base.name).resolve()
        self.base_path = base
        self.one, self.two, self.record = base / 'one', base / 'two', base / 'record'
        for folder in (self.one, self.two, self.record):
            folder.mkdir()
        indexes._base = base / 'indexes'
        self.addCleanup(setattr, indexes, '_base', None)
        self.addCleanup(indexes.close, VAULT)
        indexes.open(VAULT)
        self.model = FakeModel()
        task_models.register_source('fake', self.model)
        self.addCleanup(task_models._sources.pop, 'fake', None)
        self.manager = FakeManager()

    def place(self):
        def where(path, **extra):
            seen = os.stat(path)
            return dict(path=str(path), device=str(seen.st_dev), inode=str(seen.st_ino), **extra)
        return Place(VAULT, where(self.record), (where(self.one, id=ONE), where(self.two, id=TWO)))

    def verb(self, verb, **args):
        return handle(self.manager, self.place(), verb, args)

    def accept_in_review(self, task_id, path):
        """Accept the reading waiting for `path` the only way a reading enters a record: in Review."""
        item = next(entry for entry in self.verb('reviewItems', taskId=task_id)['items'] if entry['path'] == path)
        proposal = item['proposals'][0]
        return self.verb('decideProposal', taskId=task_id, path=path, proposalId=proposal['id'],
                         action='accept', revision=item['revision'])

    def work(self, run_id=None, cancelled=lambda: False):
        """Do what the worker would do for the last job started."""
        run_id = run_id or self.manager.started[-1]['run_id']
        with vault_store(self.place()) as store:
            run_items(store, run_id, cancelled, lambda **_: None)
        return self.verb('status', runId=run_id)

    def store(self):
        store = RecordStore.for_vault(self.record, {ONE: self.one, TWO: self.two})
        self.addCleanup(store.close)
        return store

    def tree(self):
        return {str(p): p.read_bytes() for folder in (self.one, self.two) for p in sorted(folder.rglob('*')) if p.is_file()}

    def records(self):
        return sorted(str(p.relative_to(self.record)) for p in self.record.rglob('*.md') if p.parts[-2] != '_multiwell')


class LedgerSchemaTests(Base):
    def test_only_the_first_call_runs_schema_statements(self):
        statements = []

        @contextmanager
        def traced():
            with database() as db:
                db.set_trace_callback(statements.append)
                yield db

        with indexes.using(VAULT), mock.patch.object(ledger, 'database', traced):
            self.assertIsNone(ledger.run('missing'))
            self.assertTrue(any(sql.startswith('CREATE TABLE') for sql in statements))
            self.assertTrue(any(sql.startswith('CREATE INDEX') for sql in statements))
            first = statements.copy()
            statements.clear()

            task = self.verb('create', spec=spec())
            plan = task_execution._plan_of(VAULT, task, [task_execution._current(task)])
            run = ledger.new_run(task['id'], 'run', plan, 'finished')
            ledger.plan_items(run, [task_execution.Original(f'{ONE}/x.txt', 'text', 0, 0)], 1)
            ledger.finish_item(ledger.pending(run)[0], 'failed', 'Gone.')
            self.assertEqual(ledger.counts(run)['failed'], 1)
            self.assertEqual(ledger.sent(run), 0)
            with database() as writer:
                writer.execute('BEGIN IMMEDIATE')
                self.assertEqual(ledger.run(run)['state'], 'finished')
                for verb in ('runItems', 'runSummary', 'failureReasons'):
                    self.verb(verb, runId=run)
                for verb in ('outstandingFailures', 'outstandingReasons'):
                    self.verb(verb, taskId=task['id'])
            with ledger._db() as db:
                self.assertEqual(db.execute('PRAGMA foreign_keys').fetchone()[0], 1)
                self.assertEqual(db.execute('PRAGMA busy_timeout').fetchone()[0], 30000)
                self.assertEqual(db.execute('PRAGMA journal_mode').fetchone()[0], 'wal')
            self.assertEqual([sql for sql in statements if sql.startswith(
                ('CREATE ', 'ALTER ', 'DROP ', 'PRAGMA table_info'))], [])
            self.assertIn('PRAGMA schema_version', statements)
            self.assertCountEqual([sql for sql in first if sql.startswith('PRAGMA table_info')],
                                  [f'PRAGMA table_info({table})' for table in
                                   ('task_send_items', 'task_run_items', 'task_comparison_page')])
            self.assertFalse(any(sql.startswith('ALTER TABLE') for sql in first))

    def test_replacement_with_same_version_upgrades_legacy_send_items(self):
        with indexes.using(VAULT) as root:
            ledger.run('missing')
            with database() as db:
                version = db.execute('PRAGMA schema_version').fetchone()[0]
            replacement = root / 'old.sqlite3'
            with closing(sqlite3.connect(replacement)) as old:
                old.execute("""CREATE TABLE task_send_items (
                    run_id TEXT, seq INTEGER, candidate INTEGER, path TEXT, kind TEXT, source TEXT,
                    model TEXT, fingerprint TEXT, sent INTEGER, PRIMARY KEY (run_id, seq, candidate))""")
                old.execute("INSERT INTO task_send_items VALUES('r', 0, 0, 'x', 'text', 'fake', 'm', 'f', 1)")
                old.execute(f'PRAGMA schema_version={version}')
                old.commit()
            replacement.replace(root / ledger.CATALOGUE)
            row, = ledger.send_rows('r')
            self.assertEqual((row['sent'], row['submission_rejected']), (1, 0))
            for column in ('content_digest', 'page_scope', 'image_id', 'job_id'):
                self.assertIsNone(row[column])

    def test_external_ddl_invalidates_only_the_changed_vault(self):
        other = 'b' * 32
        indexes.open(other)
        self.addCleanup(indexes.close, other)
        with indexes.using(VAULT), mock.patch.object(ledger, '_ensure', wraps=ledger._ensure) as ensure:
            run = ledger.new_run('t', 'run', {}, 'finished')
            with indexes.using(other):
                self.assertIsNone(ledger.run(run))
                with database() as db:
                    db.execute('DROP INDEX task_run_item_attempt')
            self.assertIsNotNone(ledger.run(run))
            self.assertEqual(ensure.call_count, 2)
            with indexes.using(other):
                ledger.counts(run)
                self.assertEqual(ensure.call_count, 3)
                with database() as db:
                    self.assertIsNotNone(db.execute(
                        "SELECT 1 FROM sqlite_master WHERE name='task_run_item_attempt'").fetchone())

    def test_failed_migration_rolls_back_and_retries(self):
        def fail(db):
            db.execute(ledger.SCHEMA[0])
            raise sqlite3.OperationalError('interrupted')

        with indexes.using(VAULT):
            with mock.patch.object(ledger, '_ensure', fail), self.assertRaisesRegex(sqlite3.OperationalError, 'interrupted'):
                ledger.runs()
            with database() as db:
                self.assertIsNone(db.execute("SELECT 1 FROM sqlite_master WHERE name='task_runs'").fetchone())
            self.assertEqual(ledger.runs(), [])

    def test_empty_cache_can_read_a_current_ledger_during_a_write(self):
        with indexes.using(VAULT), database() as writer:
            run = ledger.new_run('t', 'run', {}, 'running')
            writer.execute("UPDATE task_runs SET state='paused'")
            with mock.patch.object(ledger, '_ENSURED', {}):
                self.assertEqual(ledger.run(run)['state'], 'running')

    def test_upgrade_restarts_after_another_writer_changes_its_snapshot(self):
        original = ledger._ensure

        def competing_write(db):
            if ensure.call_count == 1:
                db.execute('SELECT count(*) FROM sqlite_master').fetchone()
                with database() as other:
                    other.execute('CREATE TABLE unrelated (id INTEGER)')
            original(db)

        with indexes.using(VAULT), mock.patch.object(ledger, '_ensure', side_effect=competing_write) as ensure:
            self.assertEqual(ledger.runs(), [])
            self.assertEqual(ensure.call_count, 2)
            self.assertEqual(ledger.runs(), [])
            self.assertEqual(ensure.call_count, 2)

    def test_concurrent_first_and_later_opens_only_ensure_once(self):
        barrier = threading.Barrier(6, timeout=10)

        def open_ledger(_):
            with indexes.using(VAULT):
                barrier.wait()
                return ledger.runs()

        with indexes.using(VAULT) as root:
            (root / ledger.CATALOGUE).rename(root / 'unused.sqlite3')
        with mock.patch.object(ledger, '_ensure', wraps=ledger._ensure) as ensure, ThreadPoolExecutor(6) as pool:
            for _ in range(2):
                self.assertEqual(list(pool.map(open_ledger, range(6))), [[]] * 6)
                self.assertEqual(ensure.call_count, 1)


class TaskStoreTests(Base):
    def test_a_task_survives_and_editing_keeps_the_earlier_version(self):
        task = self.verb('create', spec=spec())
        edited = self.verb('edit', taskId=task['id'], changes={'instruction': 'Describe it briefly'})
        self.assertEqual((edited['version'], edited['instruction']), (2, 'Describe it briefly'))
        unchanged = self.verb('edit', taskId=task['id'], changes={'instruction': 'Describe it briefly', 'review': False})
        self.assertEqual(unchanged['version'], 2)
        # A fresh store is a relaunch: the file is all there is.
        again = self.verb('get', taskId=task['id'])
        self.assertEqual([v['instruction'] for v in again['versions']], ['Describe it', 'Describe it briefly'])
        self.assertFalse(again['review'])
        self.assertIn('Describe it briefly', (self.record / '_multiwell/tasks.md').read_text())

    def test_review_is_on_unless_turned_off_and_a_bad_task_is_refused(self):
        self.assertTrue(self.verb('create', spec=spec())['review'])
        for bad in (spec(scope={'type': 'kind', 'kinds': ['sql']}), spec(scope={'type': 'item', 'path': '../x.txt'}),
                    spec(scope={'type': 'selection', 'paths': ['/etc/passwd']}), spec(schedule='hourly'), spec(review='no'),
                    spec(output={'kind': 'poem'}), spec(instruction=' ')):
            with self.assertRaises(TaskError):
                self.verb('create', spec=bad)

    def test_task_and_archive_kind_validation_keeps_instructions_unchanged(self):
        saved = self.verb('create', spec=spec())
        tasks_file = self.record / '_multiwell' / 'tasks.md'
        before = tasks_file.read_bytes()
        cases = [
            ('archiveItems', {'kinds': [['image']]}, 'Choose a kind of file'),
            ('create', {'spec': spec(scope={'type': 'kind', 'kinds': [{'kind': 'image'}]})},
             'Choose a kind of file'),
            ('edit', {'taskId': saved['id'], 'changes': {'output': {'kind': ['description']}}},
             'Choose what this task makes'),
        ]
        for verb, args, message in cases:
            with self.subTest(verb=verb):
                with self.assertRaisesRegex(TaskError, message):
                    self.verb(verb, **args)
                self.assertEqual(tasks_file.read_bytes(), before)
        self.assertEqual(self.verb('get', taskId=saved['id']), saved)

    def test_two_tasks_do_not_suppress_each_other(self):
        write(self.one, 'a.txt')
        first = self.verb('create', spec=spec())
        second = self.verb('create', spec=spec(name='Other', instruction='Say what it is'))
        self.verb('run', taskId=first['id'])
        self.work()
        self.verb('run', taskId=second['id'])
        self.work()
        self.assertEqual(len(self.store().load(f'{ONE}/a.txt').proposals), 2)

    def test_duplicate_saved_task_or_version_identity_blocks_edit(self):
        first = self.verb('create', spec=spec())
        self.verb('create', spec=spec(name='Another task'))
        path = self.record / '_multiwell/tasks.md'
        intact = path.read_bytes()
        store = self.store()

        for duplicate in ('task', 'version'):
            with self.subTest(duplicate=duplicate):
                path.write_bytes(intact)
                file = store.load_vault_file('tasks')
                original, other = file.meta['entries']
                if duplicate == 'task':
                    other['id'] = original['id']
                else:
                    version = original['versions'][0]
                    original['versions'].append(version | {'instruction': 'Different text under the same version'})
                store.save(file)
                before = path.read_bytes()

                with self.assertRaisesRegex(TaskError, 'saved tasks could not be read'):
                    self.verb('edit', taskId=first['id'], changes={'name': 'Changed'})
                self.assertEqual(path.read_bytes(), before)

        path.write_bytes(intact)
        self.assertEqual(self.verb('edit', taskId=first['id'], changes={'name': 'Changed'})['name'], 'Changed')

    def test_a_damaged_tasks_file_is_refused_and_left_alone(self):
        self.verb('create', spec=spec())
        file = self.record / '_multiwell/tasks.md'
        damaged = file.read_text().replace('versions:', 'versions_gone:')
        file.write_text(damaged)
        with self.assertRaises(TaskError):
            self.verb('create', spec=spec())
        self.assertEqual(file.read_text(), damaged)


class ScopeTests(Base):
    def fill(self):
        write(self.one, 'a.txt')
        write(self.one, 'sub/b.png')
        write(self.two, 'c.mp3')
        write(self.two, 'dump.sql', 'secret')
        write(self.two, 'dump.sql.txt', 'secret')
        write(self.two, 'x.sql/inner.txt', 'secret')
        write(self.one, '.hidden.txt')
        (self.one / 'link.txt').symlink_to(self.one / 'a.txt')

    def test_each_scope(self):
        self.fill()
        store = self.store()
        store.save(self._tagged(store))
        paths = lambda scope: [entry.path for entry in task_scope.resolve(store, scope)]  # noqa: E731
        everything = [f'{ONE}/a.txt', f'{ONE}/sub/b.png', f'{TWO}/c.mp3']
        self.assertEqual(paths({'type': 'vault'}), everything)
        self.assertEqual(paths({'type': 'folder', 'path': f'{ONE}/sub'}), [f'{ONE}/sub/b.png'])
        self.assertEqual(paths({'type': 'folder', 'path': TWO}), [f'{TWO}/c.mp3'])
        self.assertEqual(paths({'type': 'kind', 'kinds': ['audio', 'image']}), everything[1:])
        self.assertEqual(paths({'type': 'tag', 'tag': 'kept'}), [f'{ONE}/a.txt'])
        self.assertEqual(paths({'type': 'item', 'path': f'{TWO}/c.mp3'}), [f'{TWO}/c.mp3'])
        self.assertEqual(paths({'type': 'selection', 'paths': everything[:2]}), everything[:2])

    @staticmethod
    def _tagged(store):
        record = store.create(store.identify(f'{ONE}/a.txt'))
        record.add_tag('kept')
        return record

    def test_sql_is_never_given_to_a_model_even_when_named(self):
        self.fill()
        before = self.tree()
        named = [f'{TWO}/dump.sql', f'{TWO}/dump.sql.txt', f'{TWO}/x.sql/inner.txt']
        task = self.verb('create', spec=spec(scope={'type': 'selection', 'paths': named}))
        self.verb('run', taskId=task['id'])
        status = self.work()
        self.assertEqual((status['done'], status['failed']), (0, 3))
        self.assertEqual(self.model.seen, [])
        self.assertEqual(self.records(), [])
        self.assertEqual(self.tree(), before)

    def test_sample_picks_five_that_differ_the_same_way_each_time(self):
        for n in range(30):
            write(self.one, f'scans/s{n}.png', 'x' * (n + 1))
        for n in range(6):
            write(self.two, f'talk/t{n}.mp3', 'x' * 900)
            write(self.two, f'papers/p{n}.pdf')
        items = task_scope.listed(self.store())
        chosen = task_scope.pick_sample(items)
        self.assertEqual(len(chosen), 5)
        self.assertEqual({entry.kind for entry in chosen}, {'image', 'audio', 'pdf'})
        self.assertEqual(chosen, task_scope.pick_sample(list(reversed(items))))
        pictures = [entry for entry in items if entry.kind == 'image']
        sizes = [entry.size for entry in task_scope.pick_sample(pictures)]
        self.assertGreater(max(sizes) - min(sizes), 15, 'one kind: chosen to differ in size')
        self.assertEqual(len(task_scope.pick_sample(items[:3])), 3)

    def test_coverage_matches_what_the_record_holds(self):
        write(self.one, 'a.txt')
        write(self.one, 'b.txt')
        write(self.one, 'c.png')
        task = self.verb('create', spec=spec(review=False, scope={'type': 'kind', 'kinds': ['text']}))
        self.verb('run', taskId=task['id'])
        self.work()
        other = self.verb('create', spec=spec(name='Topics', output={'kind': 'field', 'name': 'Topics'}, scope={'type': 'item', 'path': f'{ONE}/c.png'}))
        self.verb('run', taskId=other['id'])
        self.work()
        found = self.verb('coverage')['kinds']
        self.assertEqual(found['text'], {'items': 2, 'recorded': 2, 'fields': {'description': 2}, 'waiting': 0, 'waitingBy': {}, 'acceptedBy': {task['id']: 2}})
        self.assertEqual({k: v for k, v in found['image'].items() if k != 'waitingBy'}, {'items': 1, 'recorded': 1, 'fields': {}, 'waiting': 1, 'acceptedBy': {}})
        self.assertEqual(sum(found['image']['waitingBy'].values()), 1)
        rows = self.store().rebuild_all()[0]
        self.assertEqual(sum(len(row.machine) for row in rows), 2)

    def test_time_range_is_a_low_and_a_high_or_nothing(self):
        self.assertEqual(task_scope.time_range({'image': 10}, {'image': [1.0, 3.0]})['low_seconds'], 10)
        self.assertEqual(task_scope.time_range({'image': 10}, {'image': [1.0, 3.0]})['high_seconds'], 30)
        self.assertFalse(task_scope.time_range({'image': 10}, {'image': [2.0]})['measured'])
        self.assertFalse(task_scope.time_range({'image': 10}, {'image': [2.0, 2.0]})['measured'])
        partly = task_scope.time_range({'image': 10, 'audio': 1}, {'image': [1.0, 3.0]})
        self.assertEqual((partly['measured'], partly['unmeasured']), (False, ['audio']))


class RunnerTests(Base):
    def task(self, **changes):
        return self.verb('create', spec=spec(**changes))

    def test_review_on_writes_only_proposals_and_review_off_marks_entries(self):
        write(self.one, 'a.txt')
        store = self.store()
        record = store.create(store.identify(f'{ONE}/a.txt'))
        record.add_tag('mine')
        record.set_notes('my note')
        record.set_body('my text\n')
        store.save(record)
        before = self.tree()
        task = self.task()
        self.verb('run', taskId=task['id'])
        self.work()
        kept = self.store().load(f'{ONE}/a.txt')
        self.assertEqual(kept.machine_entry('description'), None)
        self.assertEqual(kept.pending_proposals()[0]['confidence'], .9)
        # Waiting results are counted for the task that made them, not for every task of that kind.
        other = self.task(name='Another')
        waiting = self.verb('coverage')['kinds']['text']
        self.assertEqual(waiting['waitingBy'], {task['id']: 1})
        self.assertNotIn(other['id'], waiting['waitingBy'])
        self.verb('edit', taskId=task['id'], changes={'review': False, 'instruction': 'Again'})
        self.verb('run', taskId=task['id'])
        self.work()
        kept = self.store().load(f'{ONE}/a.txt')
        entry = kept.machine_entry('description')['active']
        self.assertEqual((entry['model'], entry['instruction_version'], entry['input_digest']),
                         ('Fake reader', f"{task['id']}.2", hashlib.sha256(b'a.txt').hexdigest()))
        self.assertTrue(entry['generated_at'])
        self.assertNotIn('provider', entry)
        self.assertEqual((kept.tags, kept.notes, kept.body), (['mine'], 'my note', 'my text\n'))
        self.assertEqual(self.tree(), before)

    def test_a_failed_item_is_listed_and_the_rest_go_on(self):
        for n in range(5):
            write(self.one, f'{n}.txt')
        self.model.fail = {b'2.txt'}
        task = self.task()
        self.verb('run', taskId=task['id'])
        status = self.work()
        self.assertEqual((status['state'], status['done'], status['failed']), ('finished', 4, 1))
        self.assertEqual(self.verb('failures', runId=status['runId'])['failures'],
                         [{'path': f'{ONE}/2.txt', 'kind': 'text', 'reason': 'The model could not read this one.'}])

    def test_a_file_gone_since_the_plan_is_listed(self):
        write(self.one, 'a.txt')
        path = write(self.one, 'b.txt')
        task = self.task()
        self.verb('run', taskId=task['id'])
        run_id = self.manager.started[-1]['run_id']
        with vault_store(self.place()) as store:
            ledger.plan_items(run_id, task_scope.resolve(store, {'type': 'vault'}), 1)
        path.unlink()
        status = self.work()
        self.assertEqual((status['done'], status['failed']), (1, 1))
        self.assertIn('no longer', self.verb('failures', runId=run_id)['failures'][0]['reason'])

    def test_a_paused_run_resumes_without_repeating(self):
        for n in range(6):
            write(self.one, f'{n}.txt')
        task = self.task()
        self.verb('run', taskId=task['id'])
        calls = iter([False, False, True])
        status = self.work(cancelled=lambda: next(calls, True))
        self.assertEqual((status['state'], status['done'], status['remaining']), ('paused', 2, 4))
        resumed = self.verb('run', taskId=task['id'])
        self.assertEqual(resumed['runId'], status['runId'])
        self.assertEqual(self.work()['state'], 'finished')
        self.assertEqual(len(self.model.seen), 6)
        self.assertEqual(sum(len(self.store().load(f'{ONE}/{n}.txt').proposals) for n in range(6)), 6)

    def test_a_crash_after_the_save_repeats_nothing(self):
        write(self.one, 'a.txt')
        write(self.one, 'b.txt')
        task = self.task(review=False)
        self.verb('run', taskId=task['id'])
        real = ledger.finish_item

        def crash(row, *args, **kwargs):
            raise SystemExit('power cut')
        with mock.patch.object(ledger, 'finish_item', crash), self.assertRaises(SystemExit):
            self.work()
        self.assertEqual(self.verb('status', runId=self.manager.started[-1]['run_id'])['state'], 'paused')
        self.assertIs(ledger.finish_item, real)
        self.verb('run', taskId=task['id'])
        status = self.work()
        self.assertEqual((status['done'], status['skipped']), (1, 1))
        self.assertEqual(len(self.model.seen), 2, 'the saved item is not given to the model again')
        self.assertEqual(self.store().load(f'{ONE}/a.txt').machine_entry('description')['earlier'], [])

    def test_a_person_saving_at_the_same_moment_keeps_their_change(self):
        write(self.one, 'a.txt')
        task = self.task(review=False)
        self.verb('run', taskId=task['id'])
        real, raced = RecordStore.save, []

        def save(store, record, last_check=None):
            if not raced:
                raced.append(1)
                other = self.store()
                mine = other.create(other.identify(f'{ONE}/a.txt'))
                mine.add_tag('mine')
                other.save(mine)
            real(store, record, last_check)
        with mock.patch.object(RecordStore, 'save', save):
            status = self.work()
        self.assertEqual(status['done'], 1)
        kept = self.store().load(f'{ONE}/a.txt')
        self.assertEqual(kept.tags, ['mine'])
        self.assertIsNotNone(kept.machine_entry('description'))

    def test_a_changed_original_is_reported_never_rekeyed(self):
        path = write(self.one, 'a.txt')
        task = self.task()
        self.verb('run', taskId=task['id'])
        self.work()
        path.write_bytes(b'different')
        self.verb('edit', taskId=task['id'], changes={'instruction': 'Again'})
        self.verb('run', taskId=task['id'])
        status = self.work()
        self.assertEqual(status['failed'], 1)
        self.assertIn('changed', self.verb('failures', runId=status['runId'])['failures'][0]['reason'])

    def test_a_rejected_result_is_not_asked_for_again(self):
        write(self.one, 'a.txt')
        task = self.task()
        self.verb('run', taskId=task['id'])
        self.work()
        store = self.store()
        record = store.load(f'{ONE}/a.txt')
        record.reject_proposal(record.proposals[0]['id'])
        store.save(record)
        self.verb('run', taskId=task['id'])
        status = self.work()
        self.assertEqual((status['skipped'], len(self.model.seen)), (1, 1))

    def test_sample_writes_nothing_and_keeps_the_same_five(self):
        for n in range(9):
            write(self.one, f'{n}.txt', 'x' * n)
        task = self.task()
        first = self.verb('sample', taskId=task['id'])
        self.work()
        second = self.verb('sample', taskId=task['id'], candidates=[
            {'model': FAKE, 'instruction': 'One way'}, {'model': FAKE, 'instruction': 'Another way'}])
        self.work()
        shown = self.verb('sampleResults', runId=second['runId'])
        self.assertEqual(len(shown['items']), 10)
        self.assertTrue(shown['items'][1]['result']['text'].startswith('Another way'))
        one = {row['path'] for row in self.verb('sampleResults', runId=first['runId'])['items']}
        self.assertEqual(len(one), 5)
        self.assertEqual(one, {row['path'] for row in shown['items']})
        self.assertEqual(self.records(), [])
        self.assertEqual(self.store().rebuild_all(), ([], []))
        self.assertEqual(self.verb('coverage')['kinds']['text'], {'items': 9, 'recorded': 0, 'fields': {}, 'waiting': 0, 'waitingBy': {}, 'acceptedBy': {}})

    def test_two_models_each_answer_their_own_column_of_the_same_sample(self):
        for n in range(3):
            write(self.one, f'{n}.txt', f'item {n}')
        second = FakeModel()
        second.fail.add(b'item 1')
        task_models.register_source('other', second)
        self.addCleanup(task_models._sources.pop, 'other', None)
        task = self.task()
        started = self.verb('sample', taskId=task['id'], candidates=[
            {'model': FAKE, 'instruction': 'Same words'}, {'model': {'source': 'other', 'id': 'second'}, 'instruction': 'Same words'}])
        self.work()
        shown = self.verb('sampleResults', runId=started['runId'])
        self.assertEqual([entry['model'] for entry in shown['candidates']], [FAKE, {'source': 'other', 'id': 'second'}])
        self.assertEqual((len(self.model.seen), len(second.seen)), (3, 3))
        by = {(row['path'].split('/')[-1], row['candidate']): row for row in shown['items']}
        self.assertEqual([by[(f'{n}.txt', 0)]['state'] for n in range(3)], ['done'] * 3)
        self.assertEqual([by[(f'{n}.txt', 1)]['state'] for n in range(3)], ['done', 'failed', 'done'])
        self.assertIn('could not read', by[('1.txt', 1)]['reason'])
        self.assertEqual((shown['done'], shown['failed']), (5, 1))
        self.assertEqual(self.records(), [])

    def test_time_range_comes_from_what_was_measured(self):
        for n in range(6):
            write(self.one, f'{n}.txt')
        task = self.task()
        self.assertFalse(self.verb('timeRange', taskId=task['id'])['measured'])
        clock = iter([0, 2, 0, 4, 0, 3, 0, 3, 0, 3])
        real = task_models.call_model
        self.verb('sample', taskId=task['id'])
        with mock.patch.object(task_execution, 'call_model', lambda ref, request, vault_id, send: real(ref, request, vault_id=vault_id, send=send, clock=lambda: next(clock))):
            self.work()
        shown = self.verb('timeRange', taskId=task['id'])
        self.assertEqual((shown['measured'], shown['low_seconds'], shown['high_seconds'], shown['items']), (True, 12, 24, 6))

    def test_a_model_that_goes_away_makes_the_run_wait(self):
        for n in range(4):
            write(self.one, f'{n}.txt')
        self.model.stop_after = 2
        task = self.task()
        self.verb('run', taskId=task['id'])
        status = self.work()
        self.assertEqual((status['state'], status['done'], status['failed']), ('waiting', 2, 0))
        self.assertIn('not on this Mac', status['reason'])
        self.model.issue = self.model.stop_after = None
        self.assertEqual(self.verb('tick', idleSeconds=0)['started'], status['runId'])
        self.assertEqual(self.work()['done'], 4)

    def test_a_model_that_is_missing_at_the_start_waits_and_runs_nothing(self):
        write(self.one, 'a.txt')
        self.model.issue = 'Fake reader is not on this Mac.'
        status = self.verb('run', taskId=self.task()['id'])
        self.assertEqual(status['state'], 'waiting')
        self.assertEqual(self.manager.started, [])

    def own_model(self, packages_ready=True):
        """MultiWell's own answering model, with its weights present and no real model behind it.
        Returns the stand-in for the model call."""
        detail = None if packages_ready else ('Local generation processing packages are unavailable (local_generation: mlx_vlm, mlx). '
                                              'Prepare this local capability before retrying.')
        patches = (mock.patch('rag_worker.desktop_models.model_state', return_value={'status': 'ready', 'packages_ready': detail is None, 'package_detail': detail}),
                   mock.patch('rag_worker.desktop_inference.local_generate', return_value={'text': 'A picture.', 'truncated': False}),
                   mock.patch('rag_worker.storage.DATA', self.base_path))
        started = [patch.start() for patch in patches]
        for patch in patches:
            self.addCleanup(patch.stop)
        return started[1]

    def test_missing_packages_leave_the_run_waiting_with_no_failed_items(self):
        for n in range(3):
            write(self.one, f'{n}.png')
        task = self.task(model={'source': 'multiwell', 'id': 'generation'})
        answered = self.own_model(packages_ready=False)
        at_start = self.verb('run', taskId=task['id'])
        self.assertEqual((at_start['state'], self.manager.started), ('waiting', []))
        # The packages can also go between the start and the items (alpha.11: the runtime fell back).
        with mock.patch('rag_worker.desktop_models.model_state', return_value={'status': 'ready', 'packages_ready': True}):
            self.assertEqual(self.verb('tick', idleSeconds=0)['started'], at_start['runId'])
        status = self.work()
        self.assertEqual((status['state'], status['done'], status['failed']), ('waiting', 0, 0))
        self.assertIn('processing packages are unavailable', status['reason'])
        self.assertEqual(self.verb('failures', runId=status['runId'])['failures'], [])
        self.assertEqual(answered.call_count, 0)

    def test_a_picture_the_local_model_cannot_decode_is_cannot_read_before_any_call(self):
        write(self.one, 'a.heic', b'not a picture')
        write(self.one, 'b.png', b'a picture')
        write(self.one, 'c.heif', b'not a picture either')   # a HEIF stays an item without sips, refused plainly
        answered = self.own_model()
        sips = mock.patch.object(task_models, 'SIPS', str(self.base_path / 'no-sips'))    # a Mac without sips
        sips.start()
        self.addCleanup(sips.stop)
        task = self.task(model={'source': 'multiwell', 'id': 'generation'})
        self.verb('run', taskId=task['id'])
        status = self.work()
        self.assertEqual((status['state'], status['done'], status['failed']), ('finished', 1, 2))
        self.assertEqual(sorted(self.verb('failures', runId=status['runId'])['failures'], key=lambda row: row['path']),
                         [{'path': f'{ONE}/a.heic', 'kind': 'image', 'reason': task_models.CANNOT_READ},
                          {'path': f'{ONE}/c.heif', 'kind': 'image', 'reason': task_models.CANNOT_READ}])
        self.assertEqual(answered.call_count, 1)    # the .png only
        self.assertEqual(vault_record.kind_for('c.heif'), 'image', 'what an item is does not depend on sips')

    @unittest.skipUnless(HAS_SIPS, 'needs macOS sips')
    def test_a_heic_picture_reaches_the_local_model_as_a_private_jpeg_and_the_original_is_untouched(self):
        original = write(self.one, 'photo.heic', heic())
        before = (original.read_bytes(), os.stat(original).st_mtime_ns)
        answered = self.own_model()
        seen = []

        def generate(prompt, images):
            seen.extend((path, Path(path).read_bytes()[:2]) for path in images)
            return {'text': 'A navy picture.', 'truncated': False}
        answered.side_effect = generate
        task = self.task(model={'source': 'multiwell', 'id': 'generation'})
        self.verb('run', taskId=task['id'])
        status = self.work()
        self.assertEqual((status['state'], status['done'], status['failed']), ('finished', 1, 0))
        [(path, head)] = seen
        self.assertEqual((Path(path).suffix, head), ('.jpg', b'\xff\xd8'))
        self.assertTrue(Path(path).is_relative_to(self.base_path) and not Path(path).is_relative_to(self.one))
        self.assertFalse(Path(path).parent.exists(), 'the private copies are removed')
        self.assertEqual((original.read_bytes(), os.stat(original).st_mtime_ns), before)
        self.assertEqual(sorted(p.name for p in self.one.iterdir()), ['photo.heic'])
        entries = json.dumps(self.verb('failures', runId=status['runId'])) + json.dumps(status)
        self.assertNotIn('.jpg', entries)

    @unittest.skipUnless(HAS_SIPS, 'needs macOS sips')
    def test_a_heic_that_cannot_be_converted_fails_with_the_fixed_sentence(self):
        write(self.one, 'broken.heic', b'not a picture at all')
        answered = self.own_model()
        task = self.task(model={'source': 'multiwell', 'id': 'generation'})
        self.verb('run', taskId=task['id'])
        status = self.work()
        self.assertEqual((status['state'], status['failed']), ('finished', 1))
        self.assertEqual(self.verb('failures', runId=status['runId'])['failures'],
                         [{'path': f'{ONE}/broken.heic', 'kind': 'image', 'reason': task_models.CANNOT_CONVERT}])
        self.assertEqual(answered.call_count, 0)

    def test_an_unrecognised_error_gives_its_category_and_never_its_message(self):
        class Strange(Exception):
            pass
        errors = {b'a.txt': Strange('/Users/someone/private/a.txt secret words'),
                  b'b.txt': RuntimeError('[METAL] /private/x failed'), b'c.txt': MemoryError('/private/y')}

        def call(ref, request):
            raise errors[request.read()]
        for name in ('a', 'b', 'c'):
            write(self.one, f'{name}.txt')
        self.model.call = call
        self.verb('run', taskId=self.task()['id'])
        with mock.patch('sys.stderr') as log:
            status = self.work()
        self.assertEqual((status['state'], status['failed']), ('finished', 3))
        reasons = {row['path']: row['reason'] for row in self.verb('failures', runId=status['runId'])['failures']}
        self.assertEqual(reasons[f'{ONE}/a.txt'], task_execution.UNKNOWN_FAILURE)
        self.assertEqual(reasons[f'{ONE}/b.txt'], dict(task_execution.FAILURE_CATEGORIES)[RuntimeError])
        self.assertEqual(reasons[f'{ONE}/c.txt'], dict(task_execution.FAILURE_CATEGORIES)[MemoryError])
        logged = ''.join(str(call.args) for call in log.write.call_args_list)
        for said in (*reasons.values(), logged):
            self.assertNotIn('private', said)
            self.assertNotIn('secret', said)
        self.assertIn('Strange', logged)

    def test_one_task_at_a_time_and_the_next_waits(self):
        write(self.one, 'a.txt')
        first, second = self.task(), self.task(name='Other')
        self.verb('run', taskId=first['id'])
        self.manager.is_busy = True
        queued = self.verb('run', taskId=second['id'])
        self.assertEqual(queued['state'], 'queued')
        self.assertEqual(len(self.manager.started), 1)
        self.manager.is_busy = False
        self.work(self.manager.started[0]['run_id'])
        self.assertEqual(self.verb('tick', idleSeconds=0)['started'], queued['runId'])

    def test_stop_keeps_results_and_ends_the_run(self):
        for n in range(3):
            write(self.one, f'{n}.txt')
        task = self.task()
        self.verb('run', taskId=task['id'])
        run_id = self.manager.started[-1]['run_id']
        calls = iter([False, True])
        self.work(cancelled=lambda: next(calls, True))
        stopped = self.verb('stop', runId=run_id)
        self.assertEqual(stopped['state'], 'stopped')
        self.assertEqual(self.records(), [f'{ONE}/0.txt.md'])
        self.assertNotEqual(self.verb('run', taskId=task['id'])['runId'], run_id)

    def test_a_new_kind_of_work_needs_no_change_to_the_runner(self):
        write(self.one, 'a.txt')
        stored = {}

        class Vectors:
            def already_done(self, job):
                return job.identity.fingerprint in stored

            def accept(self, outcome):
                if outcome.result.payload is None:
                    raise ItemFailed('No vector.')

            def deliver(self, job, outcome):
                stored[job.identity.fingerprint] = outcome.result.payload

        class Embedder(FakeModel):
            def call(self, ref, request):
                return ModelResult(payload=[0.0] * 768)
        task_models.register_source('fake', Embedder())
        with mock.patch.dict(task_execution.WORK, {'vectors': Vectors()}), mock.patch.dict(task_execution.OUTPUTS, {'vector': 'vectors'}), \
                mock.patch.dict('rag_worker.task_store.OUTPUTS', {'vector': 'vectors'}):
            task = self.task(output={'kind': 'vector'})
            self.verb('run', taskId=task['id'])
            status = self.work()
        self.assertEqual((status['done'], len(next(iter(stored.values())))), (1, 768))
        self.assertEqual(self.records(), [])

    def test_a_vault_folder_swapped_for_another_is_refused(self):
        write(self.one, 'a.txt')
        place = self.place()
        moved = self.base_path / 'other'
        self.one.rename(moved)
        self.one.mkdir()
        with self.assertRaises(DesktopError):
            handle(self.manager, place, 'list', {})


class VaultSpeechTests(Base):
    def setUp(self):
        try:
            self.ffmpeg = bundled_ffmpeg()
        except SourceRefused:
            self.skipTest('needs bundled ffmpeg')
        ffprobe = Path(os.environ.get('SESSION_SEARCH_FFPROBE') or Path(self.ffmpeg).with_name('ffprobe'))
        if not ffprobe.is_file() or not os.access(ffprobe, os.X_OK):
            self.skipTest('needs bundled ffprobe')
        super().setUp()

    def test_speech_writes_a_timed_record_and_exact_words_find_its_moment(self):
        fixture = ROOT / 'desktop/teaching-example/synthetic-harbour-briefing.m4a'
        source = write(self.one, 'briefing.m4a', fixture.read_bytes())
        write(self.one, 'broken.m4a', b'not a recording')
        paths = [f'{ONE}/briefing.m4a', f'{ONE}/broken.m4a']
        task = self.verb('create', spec=spec(name='Transcribe speech', model={'source': 'multiwell', 'id': 'transcription'},
                                              output={'kind': 'transcript'}, scope={'type': 'selection', 'paths': paths}, review=False))
        # The checked decoder opens and probes real originals. Only Parakeet's model call is replaced.
        def infer(pcm):
            self.assertGreater(len(pcm), 64000)
            return [{'start': 4.0, 'end': 5.0, 'text': ' Green'}, {'start': 5.0, 'end': 6.0, 'text': ' lighthouse.'}]

        before = self.tree()
        with mock.patch('rag_worker.desktop_models.model_state', return_value={'status': 'ready', 'packages_ready': True}), \
             mock.patch('rag_worker.desktop_inference.local_pcm_cues', side_effect=infer):
            self.verb('run', taskId=task['id'])
            self.assertEqual(len(self.manager.started), 1, 'the built-in speech model can admit a vault task')
            run = self.work()
        self.assertEqual((run['done'], run['failed']), (1, 1))
        failure, = self.verb('failures', runId=run['runId'])['failures']
        self.assertEqual(failure['path'], paths[1])
        self.assertIn('recording could not be read', failure['reason'])
        record = self.store().load(paths[0])
        self.assertIn('Green lighthouse.', record.machine_entry('transcript')['active']['text'])
        place = self.place()
        read_place = Place(VAULT, place.record, place.folders, place.epoch, (ONE, TWO))
        read = lambda: handle(self.manager, read_place, 'itemRecord', {'path': paths[0]})
        self.assertIn('Green lighthouse.', read()['transcript']['text'])
        self.assertEqual(self.verb('receipts')['receipts'][task['id']]['accepted'], 1)
        hit, = runner.find_words([self.place()], 'green lighthouse')['hits']
        self.assertEqual((hit['path'], hit['place']), (paths[0], {'start': 4.0, 'end': 6.0}))
        self.assertEqual(self.tree(), before)
        source.write_bytes(b'replacement')
        self.assertEqual(runner.find_words([self.place()], 'green lighthouse')['hits'], [])
        self.assertIsNone(read()['transcript'])

    def test_long_original_keeps_late_word_times_across_pcm_windows(self):
        fixture = ROOT / 'desktop/teaching-example/synthetic-harbour-briefing.m4a'
        recording = self.one / 'interview.m4a'
        subprocess.run([self.ffmpeg, '-v', 'error', '-stream_loop', '-1', '-i', str(fixture),
                        '-t', '612', '-c', 'copy', str(recording)], check=True, capture_output=True)
        path = f'{ONE}/interview.m4a'
        task = self.verb('create', spec=spec(name='Transcribe speech', model={'source': 'multiwell', 'id': 'transcription'},
                                              output={'kind': 'transcript'}, scope={'type': 'item', 'path': path}, review=False))
        windows = []

        def infer(pcm):
            seconds = len(pcm) / 64000
            windows.append(seconds)
            if len(windows) == 6:
                return [{'start': 80.0, 'end': 82.0, 'text': ' Silver lantern.'}]
            return [{'start': 9.0, 'end': 11.0, 'text': ' Early words.'}]

        with mock.patch('rag_worker.desktop_models.model_state', return_value={'status': 'ready', 'packages_ready': True}), \
             mock.patch('rag_worker.desktop_inference.local_pcm_cues', side_effect=infer):
            self.verb('run', taskId=task['id'])
            state = self.work()
        self.assertEqual((state['done'], state['failed'], len(windows)), (1, 0, 6))
        hit, = runner.find_words([self.place()], 'silver lantern')['hits']
        self.assertEqual((hit['path'], hit['place']), (path, {'start': 605.0, 'end': 607.0}))

    def _video_with_audio(self, *, offset):
        name = 'short-audio.mkv'
        speech = ROOT / 'desktop/teaching-example/synthetic-harbour-briefing.m4a'
        subprocess.run([self.ffmpeg, '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', '32x32', '-r', '1', '-i', 'pipe:0',
                        '-itsoffset', str(offset), '-t', '3', '-i', str(speech), '-t', '130',
                        '-c:v', 'mpeg4', '-c:a', 'aac', str(self.one / name)],
                       input=bytes(32 * 32 * 3 * 130), check=True, capture_output=True, timeout=20)
        return f'{ONE}/{name}'

    def _transcribe_video(self, path, decoder):
        task = self.verb('create', spec=spec(name='Transcribe speech', model={'source': 'multiwell', 'id': 'transcription'},
                                              output={'kind': 'transcript'}, scope={'type': 'item', 'path': path}, review=False))
        with mock.patch('rag_worker.desktop_models.model_state', return_value={'status': 'ready', 'packages_ready': True}), \
             mock.patch('rag_worker.desktop_inference.local_pcm_cues', side_effect=decoder) as infer:
            self.verb('run', taskId=task['id'])
            run = self.work()
        return run, infer.call_count

    def test_video_keeps_speech_when_its_audio_track_ends_before_the_picture(self):
        path = self._video_with_audio(offset=0)

        def infer(pcm):
            self.assertGreater(len(pcm), 64000)
            return [{'start': .5, 'end': 1.5, 'text': ' Short briefing.'}]

        run, calls = self._transcribe_video(path, infer)
        failures = self.verb('failures', runId=run['runId'])['failures']
        self.assertEqual((run['done'], run['failed'], calls), (1, 0, 1), failures)
        transcript = self.store().load(path).machine_entry('transcript')['active']['text']
        self.assertIn('Short briefing.', transcript)
        hit, = runner.find_words([self.place()], 'short briefing')['hits']
        self.assertEqual((hit['path'], hit['place']), (path, {'start': .5, 'end': 1.5}))

    def test_video_with_an_audio_track_but_no_pcm_keeps_the_existing_failure(self):
        # Matroska retains the audio track in its header even when every packet is past -t.
        path = self._video_with_audio(offset=135)
        run, calls = self._transcribe_video(path, lambda _: self.fail('model received empty PCM'))
        self.assertEqual((run['done'], run['failed'], calls), (0, 1, 0))
        failure, = self.verb('failures', runId=run['runId'])['failures']
        self.assertEqual((failure['path'], failure['reason']), (path, 'This recording could not be read.'))
        self.assertIsNone(self.store().load(path))


@unittest.skipUnless(HAS_SIPS, 'needs macOS sips')
class ConversionBoundsTests(unittest.TestCase):
    """What sips is asked to decode, and what its JPEG must be before anything uses it. A stand-in
    `sips` answers the size question as told and converts with the real one, or hands back a given file."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.base = Path(folder.name).resolve()
        self.source = self.base / 'item-0.heic'
        self.source.write_bytes(heic())
        self.target = self.base / 'item-0.jpg'
        patch = mock.patch('rag_worker.storage.DATA', self.base)
        patch.start()
        self.addCleanup(patch.stop)

    def fake_sips(self, probe, code=0, hand_back=None):
        script, said = self.base / 'sips', self.base / 'said.txt'
        said.write_text(probe)
        convert = f'cp {hand_back} "$last"' if hand_back else 'exec /usr/bin/sips "$@"'
        script.write_text(textwrap.dedent(f"""\
            #!/bin/sh
            if [ "$1" = "-g" ]; then cat {said}; exit {code}; fi
            for last; do :; done
            {convert}
            """))
        script.chmod(0o700)
        patch = mock.patch.object(task_models, 'SIPS', str(script))
        patch.start()
        self.addCleanup(patch.stop)

    def refused(self, reason):
        with self.assertRaises(ItemFailed) as caught:
            task_models.as_jpeg(self.source, self.target)
        self.assertEqual(str(caught.exception), reason)

    def test_a_picture_declaring_too_many_pixels_is_never_converted(self):
        for width, height in ((12000, 9000), (16385, 8)):     # 108 megapixels; one side past 16384
            self.fake_sips(f'{self.source}\n  pixelWidth: {width}\n  pixelHeight: {height}\n')
            self.refused(task_models.TOO_LARGE_TO_CONVERT)
        self.fake_sips(f'{self.source}\n  pixelWidth: 8064\n  pixelHeight: 6048\n')   # a 48-megapixel iPhone photo
        task_models.as_jpeg(self.source, self.target)

    def test_a_size_field_given_twice_is_refused_even_when_one_reads_well(self):
        for probe in ('  pixelWidth: 16\n  pixelWidth: lots\n  pixelHeight: 12\n',
                      '  pixelWidth: 16\n  pixelHeight: 12\n  pixelHeight: -3\n',
                      '  pixelWidth: 16\n  pixelHeight: 12\n  pixelWidth:16\n'):
            self.fake_sips(probe)
            self.refused(task_models.CANNOT_CONVERT)

    def test_a_size_that_cannot_be_read_or_a_jpeg_out_of_bounds_is_refused(self):
        from PIL import Image
        for probe, code in (('pixelWidth: 16\n  pixelHeight: 12\n', 1), ('  pixelWidth: <nil>\n', 0), ('', 0),
                            ('  pixelWidth: 16\n  pixelHeight: 0\n', 0)):
            self.fake_sips(probe, code)
            self.refused(task_models.CANNOT_CONVERT)
        wide = self.base / 'wide.jpg'
        Image.new('RGB', (5000, 4), 'navy').save(wide)
        self.fake_sips('  pixelWidth: 16\n  pixelHeight: 12\n', hand_back=wide)
        self.refused(task_models.CANNOT_CONVERT)
        with self.assertRaises(ItemFailed):
            task_models.picture_as_jpeg(self.source.read_bytes(), '.heic')
        (self.base / 'not.jpg').write_bytes(b'\xff\xd8 but nothing a decoder takes')
        self.fake_sips('  pixelWidth: 16\n  pixelHeight: 12\n', hand_back=self.base / 'not.jpg')
        self.refused(task_models.CANNOT_CONVERT)


class PrivateCopySweepTests(unittest.TestCase):
    def folders(self):
        """(data, outside, a dead process's number), each folder removed afterwards."""
        made = []
        for _ in range(2):
            folder = tempfile.TemporaryDirectory()
            self.addCleanup(folder.cleanup)
            made.append(Path(folder.name).resolve())
        ended = subprocess.Popen(['/usr/bin/true'])
        ended.wait()
        return made[0], made[1], ended.pid

    def test_a_data_folder_that_is_a_symlink_is_not_swept(self):
        data, outside, dead = self.folders()
        eligible = outside / f'.task-{dead}-abcdefgh'
        eligible.mkdir()
        (eligible / 'keep').write_text('x')
        link = data / 'linked-data'
        link.symlink_to(outside)
        self.assertFalse(task_models.sweep_private_copies(link))
        self.assertEqual((eligible / 'keep').read_text(), 'x')
        (data / 'file-data').write_text('not a folder')
        self.assertFalse(task_models.sweep_private_copies(data / 'file-data'))

    def test_a_folder_above_data_swapped_before_the_open_leaves_the_outside_alone(self):
        import shutil as _shutil
        from rag_worker import task_models
        root = Path(tempfile.mkdtemp())
        self.addCleanup(_shutil.rmtree, root, True)
        app, outside = root / 'app', root / 'outside'
        (app / 'data').mkdir(parents=True)
        victim = outside / 'data' / '.task-999999999-abcdefgh'
        victim.mkdir(parents=True)
        (victim / 'keep').write_text('keep')
        real_open = os.open
        def swap_then_open(path, *args, **kwargs):
            if str(path) == str(app / 'data'):
                app.rename(root / 'app-moved')
                app.symlink_to(outside, target_is_directory=True)
            return real_open(path, *args, **kwargs)
        with mock.patch.object(task_models.os, 'open', swap_then_open):
            swept = task_models.sweep_private_copies(str(app / 'data'))
        self.assertFalse(swept)
        self.assertTrue((victim / 'keep').exists())

    def test_a_data_folder_swapped_for_a_symlink_after_listing_leaves_the_outside_alone(self):
        base, outside, dead = self.folders()
        data, moved = base / 'data', base / 'moved'
        data.mkdir()
        name = f'.task-{dead}-abcdefgh'
        (data / name).mkdir()
        (data / name / 'item-0.heic').write_bytes(b'x')
        (outside / name).mkdir()
        (outside / name / 'keep').write_text('x')
        real = os.scandir

        def listed_then_swapped(where):
            if moved.exists():          # rmtree's own listings, after the sweep's
                return real(where)
            with real(where) as listing:
                entries = list(listing)
            data.rename(moved)          # between the listing and the removal, DATA becomes a symlink outside
            data.symlink_to(outside)
            return iter(entries)
        with mock.patch('os.scandir', listed_then_swapped):
            task_models.sweep_private_copies(data)
        self.assertEqual((outside / name / 'keep').read_text(), 'x')
        self.assertFalse((moved / name).exists(), 'the folder that was listed is the one removed')

    def test_a_name_with_a_trailing_newline_is_not_ours(self):
        data, _outside, dead = self.folders()
        for name in (f'.task-{dead}-abcdefgh\n', '.convert-abcdefgh\n'):
            (data / name).mkdir()
        task_models.sweep_private_copies(data, earlier_versions=True)
        self.assertEqual(sorted(path.name for path in data.iterdir()), sorted([f'.task-{dead}-abcdefgh\n', '.convert-abcdefgh\n']))

    def test_copies_left_by_a_killed_worker_are_swept_and_nothing_else(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        data = Path(folder.name).resolve()
        ended = subprocess.Popen(['/usr/bin/true'])
        ended.wait()
        dead, alive = ended.pid, os.getpid()
        outside = data.parent / f'{data.name}-outside'
        outside.mkdir()
        self.addCleanup(shutil.rmtree, outside, ignore_errors=True)
        (outside / 'keep').write_text('x')
        made = {name: data / name for name in (f'.task-{dead}-abcd_123', f'.convert-{dead}-zz9_zz9z', f'.task-{alive}-abcdefgh',
                                               f'.convert-{alive}-abcdefgh', '.task-abcdefgh', '.convert-notours', 'task-1-abcdefgh')}
        for path in made.values():
            path.mkdir()
            (path / 'item-0.heic').write_bytes(b'x')
        (data / f'.task-{dead}-linkedxx').symlink_to(outside)
        task_models.sweep_private_copies(data)
        left = sorted(path.name for path in data.iterdir())
        self.assertEqual(left, sorted([f'.task-{alive}-abcdefgh', f'.convert-{alive}-abcdefgh', '.task-abcdefgh',
                                       '.convert-notours', 'task-1-abcdefgh', f'.task-{dead}-linkedxx']))
        task_models.sweep_private_copies(data, earlier_versions=True)   # at engine start, before any worker
        self.assertNotIn('.task-abcdefgh', [path.name for path in data.iterdir()])
        self.assertEqual((outside / 'keep').read_text(), 'x')

    def test_private_copies_carry_their_owner_and_the_engine_sweeps_at_start_and_after_a_stop(self):
        from rag_worker import desktop_jobs
        with tempfile.TemporaryDirectory() as folder, mock.patch('rag_worker.storage.DATA', Path(folder)):
            seen = []
            real = task_models.as_jpeg
            with mock.patch.object(task_models, 'as_jpeg', lambda source, target: seen.append(Path(source).parent.name) or real(source, target)):
                with self.assertRaises(ItemFailed):
                    task_models.picture_as_jpeg(b'not a picture', '.heic')
            self.assertRegex(seen[0], rf'^\.convert-{os.getpid()}-')
        manager = desktop_jobs.JobManager.__new__(desktop_jobs.JobManager)
        manager.lock, manager.operation = __import__('threading').RLock(), 'task'
        manager.process = mock.Mock(stdin=None, **{'poll.return_value': 0})
        with mock.patch.object(task_models, 'sweep_private_copies') as sweep, \
             mock.patch.object(desktop_jobs, 'read_json', return_value={}), mock.patch('rag_worker.desktop_import.cleanup_extractions'):
            manager.reap()
            sweep.assert_called_once_with(desktop_jobs.DATA)
            manager.job = lambda: {'state': 'idle'}
            manager.recover()
            sweep.assert_called_with(desktop_jobs.DATA, earlier_versions=True)


class CheckTests(Base):
    """The one place ticket 28's check goes: it refuses unless a source says it runs on this Mac."""

    def test_only_a_model_that_says_it_runs_here_is_used(self):
        write(self.one, 'a.txt')
        before = self.tree()
        task = self.verb('create', spec=spec(review=False))
        for model in (FakeModel(runs='leaves-this-mac', provider='SomeCompany'), FakeModel(runs=task_models.UNKNOWN)):
            task_models.register_source('fake', model)
            status = self.verb('run', taskId=task['id'])
            self.assertEqual(status['state'], 'refused')
            self.assertEqual(self.manager.started, [])
            self.assertEqual(model.seen, [])
        self.assertEqual(self.records(), [])
        self.assertEqual(self.tree(), before)
        self.assertEqual(self.verb('tick', idleSeconds=9999)['started'], None)

    def test_every_call_is_checked_not_only_the_start(self):
        write(self.one, 'a.txt')
        write(self.one, 'b.txt')
        task = self.verb('create', spec=spec())
        self.verb('run', taskId=task['id'])
        self.model.runs = 'leaves-this-mac'
        status = self.work()
        self.assertEqual((status['state'], status['done']), ('refused', 0))
        self.assertEqual(self.model.seen, [])

    def test_a_sample_is_checked_too(self):
        write(self.one, 'a.txt')
        task = self.verb('create', spec=spec())
        self.model.runs = 'leaves-this-mac'
        self.assertEqual(self.verb('sample', taskId=task['id'])['state'], 'refused')

    def test_an_unknown_source_is_refused(self):
        task = self.verb('create', spec=spec(model={'source': 'nobody', 'id': 'x'}))
        self.assertEqual(self.verb('run', taskId=task['id'])['state'], 'refused')

    def test_multiwell_model_never_follows_settings_to_another_computer(self):
        import rag_worker.desktop_inference as inference
        write(self.one, 'a.txt')
        source = task_models.MultiWellSource()
        ref = ModelRef('multiwell', 'generation')
        request = task_models.ModelRequest('Describe', 'description', 'text', '.txt', lambda: b'item words')
        with mock.patch.object(inference, 'local_generate', return_value={'text': 'made', 'truncated': False}) as local, \
                mock.patch.object(inference, 'generate', side_effect=AssertionError('followed Settings')):
            result = source.call(ref, request)
        self.assertEqual(result.text, 'made')
        self.assertIn('item words', local.call_args.args[0])
        self.assertEqual(source.info(ref).runs, THIS_MAC)


class ScheduleTests(Base):
    def run_due(self):
        return self.verb('tick', idleSeconds=0)['started']

    def test_only_when_i_press_run_never_starts_itself(self):
        write(self.one, 'a.txt')
        self.verb('create', spec=spec(schedule='manual'))
        self.assertIsNone(self.verb('tick', idleSeconds=99999)['started'])

    def test_now_runs_once_per_version(self):
        write(self.one, 'a.txt')
        task = self.verb('create', spec=spec(schedule='now'))
        self.assertTrue(self.run_due())
        self.work()
        self.assertIsNone(self.run_due())
        self.verb('edit', taskId=task['id'], changes={'instruction': 'Again'})
        self.assertTrue(self.run_due())

    def test_when_idle_waits_for_the_mac_to_be_idle(self):
        write(self.one, 'a.txt')
        self.verb('create', spec=spec(schedule='idle'))
        self.assertIsNone(self.verb('tick', idleSeconds=30)['started'])
        self.assertTrue(self.verb('tick', idleSeconds=task_run_control.IDLE_AFTER_SECONDS)['started'])

    def test_a_paused_task_stays_paused(self):
        write(self.one, 'a.txt')
        self.verb('create', spec=spec(schedule='now'))
        run_id = self.run_due()
        self.work(cancelled=lambda: True)
        self.assertEqual(self.verb('status', runId=run_id)['state'], 'paused')
        self.assertIsNone(self.run_due())

    def test_nothing_starts_while_a_job_runs(self):
        write(self.one, 'a.txt')
        self.verb('create', spec=spec(schedule='now'))
        self.manager.is_busy = True
        self.assertIsNone(self.run_due())
        self.assertEqual(self.manager.started, [])

    def test_new_files_runs_only_on_items_new_to_the_folders(self):
        write(self.one, 'old.txt')
        task = self.verb('create', spec=spec(schedule='arrival'))
        self.assertIsNone(self.run_due())
        write(self.one, 'new.txt')
        write(self.two, 'also.txt')
        write(self.one, 'copying.txt', age=0)
        write(self.one, 'dump.sql')
        self.assertTrue(self.run_due())
        status = self.work()
        self.assertEqual(status['total'], 2)
        self.assertEqual(len(self.model.seen), 2)
        self.assertEqual(self.records(), [f'{TWO}/also.txt.md', f'{ONE}/new.txt.md'] if ONE > TWO else [f'{ONE}/new.txt.md', f'{TWO}/also.txt.md'])
        self.assertIsNone(self.run_due(), 'each new file runs once')
        os.utime(self.one / 'copying.txt', (time.time() - 600, time.time() - 600))
        self.assertTrue(self.run_due(), 'once it has settled')
        self.assertEqual(self.work()['total'], 1)
        self.assertEqual(self.verb('get', taskId=task['id'])['schedule'], 'arrival')

    def test_a_moved_file_with_a_record_is_not_new(self):
        write(self.one, 'a.txt')
        task = self.verb('create', spec=spec(schedule='arrival', scope={'type': 'vault'}))
        self.verb('run', taskId=task['id'])
        self.work()
        (self.one / 'a.txt').rename(self.one / 'b.txt')
        self.assertIsNone(self.run_due())

    def test_a_lost_baseline_runs_nothing(self):
        write(self.one, 'a.txt')
        task = self.verb('create', spec=spec(schedule='arrival'))
        with indexes.using(VAULT), database() as db:
            db.execute('DELETE FROM task_seen')
        self.assertIsNone(self.run_due())
        self.assertIsNone(self.run_due())
        self.assertEqual(self.manager.started, [])
        self.assertEqual(self.verb('get', taskId=task['id'])['schedule'], 'arrival')


class RecordStoreForVaultTests(Base):
    def test_folders_keep_apart_and_the_rebuild_reads_them_all(self):
        write(self.one, 'same.txt', 'one')
        write(self.two, 'same.txt', 'two')
        store = self.store()
        for key in (ONE, TWO):
            store.save(store.create(store.identify(f'{key}/same.txt')))
        rows, problems = store.rebuild_all()
        self.assertEqual((len(rows), problems), (2, []))
        self.assertEqual(store.match(store.identify(f'{ONE}/same.txt')).status, 'same')
        self.assertEqual(indexes.replace_record_items(VAULT, store), {'items': 2, 'problems': 0})

    def test_refuses_what_is_not_the_vaults(self):
        (self.base_path / 'outside.txt').write_text('no')
        (self.one / 'out.txt').symlink_to(self.base_path / 'outside.txt')
        store = self.store()
        for bad in (f'{ONE}/out.txt', f'{"3" * 32}/a.txt', ONE):
            with self.assertRaises(vault_record.RecordError):
                store.identify(bad)
        for overlapping in ({ONE: self.record / 'inside'}, {ONE: self.base_path}):
            (self.record / 'inside').mkdir(exist_ok=True)
            with self.assertRaises(vault_record.ContainmentError):
                RecordStore.for_vault(self.record, overlapping)
        with self.assertRaises(vault_record.ContainmentError):
            RecordStore.for_vault(self.record, {'names': self.one})

    def test_read_original_refuses_too_large_and_sql(self):
        write(self.one, 'a.txt', 'x' * 100)
        write(self.one, 'b.sql', 'secret')
        store = self.store()
        with self.assertRaises(vault_record.TooLarge):
            store.read_original(f'{ONE}/a.txt', 10)
        with self.assertRaises(vault_record.UnsupportedKind):
            store.read_original(f'{ONE}/b.sql', 1000)


JOB_SCRIPT = '''
import hashlib, json, os, sys, time
from pathlib import Path
from rag_worker import desktop_jobs as j, storage as s, task_ledger as ledger, task_runner as runner
from rag_worker.vault_index import indexes
manager = j.JobManager()
base = Path(os.environ['TEST_BASE'])
vault = 'a' * 32
folder, record = base / 'one', base / 'record'
folder.mkdir(); record.mkdir()
total = int(os.environ['TEST_ITEMS'])
for n in range(total):
    (folder / f'{n:05}.txt').write_text(str(n))
(folder / 'bad.txt').write_text('bad')
(folder / 'dump.sql').write_text('secret')
def where(path, **extra):
    seen = os.stat(path)
    return dict(path=str(path), device=str(seen.st_dev), inode=str(seen.st_ino), **extra)
place = runner.Place(vault, where(record), (where(folder, id='1' * 32),))
indexes.open(vault)
def verb(name, **args):
    return runner.handle(manager, place, name, args)
task = verb('create', spec=dict(name='Read', instruction='Read', model=dict(source='fake', id='reader'), output=dict(kind='description'), scope=dict(type='vault')))
run = verb('run', taskId=task['id'])
assert run['state'] == 'starting', run
# Pause part way through, by the same request the app sends.
deadline = time.monotonic() + 30
while verb('status', runId=run['runId'])['done'] < 20 and time.monotonic() < deadline:
    time.sleep(.02)
verb('pause', runId=run['runId'])
while manager.busy() and time.monotonic() < deadline + 30:
    time.sleep(.02)
paused = verb('status', runId=run['runId'])
assert paused['state'] == 'paused' and paused['done'] >= 20 and paused['remaining'] > 0, paused
resumed = verb('run', taskId=task['id'])
assert resumed['runId'] == run['runId'], resumed
deadline = time.monotonic() + float(os.environ['TEST_SECONDS'])
while manager.busy() and time.monotonic() < deadline:
    time.sleep(.1)
final = verb('status', runId=run['runId'])
assert final['state'] == 'finished', final
assert (final['done'], final['failed'], final['total']) == (total, 1, total + 1), final
assert verb('failures', runId=run['runId'])['failures'][0]['reason'] == 'The model could not read this one.'
calls = (base / 'calls.txt').read_text().split()
assert len(calls) == len(set(calls)) == total + 1, 'an item was given to the model twice'
assert 'secret' not in calls
assert verb('coverage')['kinds']['text']['waiting'] == total
assert manager.job()['state'] == 'idle', manager.job()
assert indexes.record_items(vault)[0]['pending_proposals'] == 1
manager.close()
print('passed')
'''
FAKE_PLANT = '''
import os, time
from rag_worker import task_models as m
class Fake:
    def info(self, ref):
        return m.ModelInfo('Fake reader', frozenset({'text'}), m.THIS_MAC)
    def ready(self, ref):
        return None
    def call(self, ref, request):
        data = request.read().decode()
        with open(os.path.join(os.environ['TEST_BASE'], 'calls.txt'), 'a') as stream:
            stream.write(data.replace(' ', '') + '\\n')
        if data == 'bad':
            raise m.ItemFailed('The model could not read this one.')
        return m.ModelResult('made: ' + data)
m.register_source('fake', Fake())
'''


class ReviewFixTests(Base):
    def task(self, **changes):
        return self.verb('create', spec=spec(**changes))

    # 1: revocation
    def test_a_worker_told_to_stop_writes_nothing_it_was_holding(self):
        write(self.one, 'a.txt')
        task = self.task(review=False)
        self.verb('run', taskId=task['id'])
        run_id = self.manager.started[-1]['run_id']
        with vault_store(self.place()) as store:
            run_items(store, run_id, lambda: False, lambda **_: None, lambda: True)
        status = self.verb('status', runId=run_id)
        self.assertEqual((status['state'], status['remaining']), ('paused', 1))
        self.assertEqual(self.records(), [])

    def test_a_stop_during_the_write_drops_the_result_and_leaves_the_item_to_do(self):
        write(self.one, 'a.txt')
        store = self.store()
        record = store.create(store.identify(f'{ONE}/a.txt'))
        record.add_tag('mine')
        store.save(record)
        on_disk = (self.record / ONE / 'a.txt.md').read_bytes()
        task = self.task(review=False)
        self.verb('run', taskId=task['id'])
        run_id = self.manager.started[-1]['run_id']
        answers = iter([False])  # free after the model returns; stopped by the time the record is locked
        with vault_store(self.place()) as store:
            run_items(store, run_id, lambda: False, lambda **_: None, lambda: next(answers, True))
        status = self.verb('status', runId=run_id)
        self.assertEqual((status['state'], status['done'], status['remaining']), ('paused', 0, 1))
        self.assertEqual((self.record / ONE / 'a.txt.md').read_bytes(), on_disk)
        self.assertEqual([p.name for p in (self.record / ONE).iterdir() if p.name.startswith('.mw-')], [])
        self.verb('run', taskId=task['id'])
        self.assertEqual(self.work()['done'], 1)

    def test_a_place_from_before_a_revocation_is_refused_and_the_worker_stopped(self):
        task = self.task()
        self.verb('run', taskId=task['id'])
        self.manager.is_busy = True
        self.manager.job = lambda: {'task_run_id': 'x', 'task_vault_id': VAULT}
        self.addCleanup(runner._fences.clear)
        runner.revoke(self.manager, VAULT, 5)
        self.assertFalse(self.manager.is_busy)
        with self.assertRaises(TaskError):
            handle(self.manager, self.place(), 'list', {})
        handle(self.manager, self._at(5), 'list', {})

    def _at(self, epoch):
        place = self.place()
        return Place(place.vault_id, place.record, place.folders, epoch)

    def test_another_vaults_worker_is_left_alone(self):
        self.manager.is_busy = True
        self.manager.job = lambda: {'task_run_id': 'x', 'task_vault_id': 'b' * 32}
        runner.stop_worker(self.manager, VAULT)
        self.assertTrue(self.manager.is_busy)

    # 2: resume
    def test_a_paused_run_is_not_resumed_on_an_old_plan(self):
        write(self.one, 'a.txt')
        write(self.one, 'b.txt')
        def changed(change):
            task = self.task(review=False)
            first = self.verb('run', taskId=task['id'])
            self.work(cancelled=lambda: True)
            self.verb('edit', taskId=task['id'], changes=change)
            second = self.verb('run', taskId=task['id'])
            self.assertNotEqual(second['runId'], first['runId'])
            self.assertEqual(self.verb('status', runId=first['runId'])['state'], 'stopped')
            self.work()
        entry = lambda name: self.store().load(f'{ONE}/{name}').machine_entry('description')  # noqa: E731
        changed({'review': True})
        self.assertIsNone(entry('a.txt'), 'review turned on: no entry goes straight in')
        changed({'scope': {'type': 'item', 'path': f'{ONE}/a.txt'}})
        self.assertIsNotNone(entry('a.txt'))
        self.assertIsNone(entry('b.txt'), 'scope narrowed: the old plan is not used')

    def test_queued_work_is_not_admitted_on_an_old_plan(self):
        write(self.one, 'a.txt')
        task = self.task(review=False)
        self.manager.is_busy = True
        queued = self.verb('run', taskId=task['id'])
        self.verb('edit', taskId=task['id'], changes={'review': True})
        self.manager.is_busy = False
        self.assertIsNone(self.verb('tick', idleSeconds=0)['started'])
        self.assertEqual(self.verb('status', runId=queued['runId'])['state'], 'stopped')
        self.assertEqual(self.manager.started, [])

    # 3: reserved folder
    def test_the_reserved_folder_inside_a_vault_folder_is_never_an_item(self):
        write(self.one, '_multiwell/tasks.txt', 'private')
        write(self.one, '_MultiWell/other.txt', 'private')
        write(self.one, 'sub/_multiwell/fine.txt', 'kept')
        self.assertEqual([entry.path for entry in task_scope.listed(self.store())], [f'{ONE}/sub/_multiwell/fine.txt'])
        task = self.task(scope={'type': 'item', 'path': f'{ONE}/_multiwell/tasks.txt'})
        self.verb('run', taskId=task['id'])
        status = self.work()
        self.assertEqual((status['failed'], self.model.seen, self.records()), (1, [], []))
        with self.assertRaises(vault_record.ContainmentError):
            self.store().load(f'{ONE}/_multiwell/tasks.txt')

    # 4: rejection
    def test_a_rejection_holds_across_instruction_edits_until_asked_again(self):
        write(self.one, 'a.txt')
        task = self.task()
        self.verb('run', taskId=task['id'])
        self.work()
        store = self.store()
        record = store.load(f'{ONE}/a.txt')
        record.reject_proposal(record.proposals[0]['id'])
        store.save(record)
        self.verb('edit', taskId=task['id'], changes={'instruction': 'Reworded'})
        self.verb('run', taskId=task['id'])
        self.assertEqual((self.work()['skipped'], len(self.model.seen)), (1, 1))
        other = self.task(name='Another task')
        self.verb('run', taskId=other['id'])
        self.assertEqual(self.work()['done'], 1, 'another task is not bound by it')
        with self.assertRaises(TaskError):
            self.verb('reask', taskId=other['id'], path=f'{ONE}/a.txt')
        self.verb('reask', taskId=task['id'], path=f'{ONE}/a.txt')
        self.verb('run', taskId=task['id'])
        self.assertEqual(self.work()['done'], 1)
        waiting = [p for p in self.store().load(f'{ONE}/a.txt').pending_proposals() if p.get('task') == task['id']]
        self.assertEqual(len(waiting), 1)

    def test_a_proposal_with_no_task_field_is_placed_by_its_version_label(self):
        write(self.one, 'a.txt')
        task = self.task()
        self.verb('run', taskId=task['id'])
        self.work()
        store = self.store()
        record = store.load(f'{ONE}/a.txt')
        record.reject_proposal(record.proposals[0]['id'])
        del record.meta['proposals'][0]['task']
        store.save(record)
        kept = self.store().load(f'{ONE}/a.txt')
        self.assertTrue(kept.rejected_for(task['id']))
        self.assertFalse(kept.rejected_for('someone-else'))
        self.assertTrue(kept.reask(task['id']))
        self.assertFalse(kept.rejected_for(task['id']))

    def test_asking_again_replaces_an_identical_rejected_result(self):
        write(self.one, 'a.txt')
        task = self.task()
        self.verb('run', taskId=task['id'])
        self.work()
        store = self.store()
        record = store.load(f'{ONE}/a.txt')
        record.reject_proposal(record.proposals[0]['id'])
        store.save(record)
        self.verb('reask', taskId=task['id'], path=f'{ONE}/a.txt')
        self.verb('run', taskId=task['id'])
        self.assertEqual(self.work()['done'], 1)
        self.assertEqual([p['state'] for p in self.store().load(f'{ONE}/a.txt').proposals], ['pending'])

    # 5: documents
    RTF = r'{\rtf1\ansi Rent arrears in the paper.\par}'

    def test_documents_are_items_and_read_through_the_readers_conversion(self):
        write(self.one, 'paper.rtf', self.RTF)
        write(self.one, 'page.html001', '<html><head><title>no</title><script>no()</script></head><body><p>Seen &amp; read</p></body></html>')
        write(self.one, 'dump.html', '-- MySQL dump 10.13\nsecret')
        write(self.one, 'fake.docx', 'not a word file')
        write(self.one, 'x.sql.html', 'secret')
        self.assertEqual(self.verb('coverage')['kinds']['document']['items'], 4)
        task = self.task(scope={'type': 'kind', 'kinds': ['document']})
        self.verb('run', taskId=task['id'])
        with mock.patch('rag_worker.document_derived.DATA', self.base_path):
            status = self.work()
        self.assertEqual((status['done'], status['failed']), (2, 2), self.verb('failures', runId=status['runId']))
        given = b' '.join(self.model.seen)
        self.assertIn(b'Rent arrears in the paper.', given)
        self.assertIn(b'Seen & read', given)
        self.assertNotIn(b'no()', given)
        self.assertNotIn(b'secret', given)
        self.assertNotIn(b'rtf1', given)

    def test_a_model_that_cannot_take_an_item_says_so_for_that_item(self):
        write(self.one, 'paper.rtf', self.RTF)
        write(self.one, 'notes.txt')
        task_models.register_source('fake', FakeModel(reads=frozenset({'text'})))
        task = self.task()
        self.verb('run', taskId=task['id'])
        status = self.work()
        self.assertEqual((status['done'], status['failed']), (1, 1))
        self.assertEqual(self.verb('failures', runId=status['runId'])['failures'],
                         [{'path': f'{ONE}/paper.rtf', 'kind': 'document', 'reason': 'This model cannot read this kind of file.'}])

    def test_a_text_file_that_is_a_dump_inside_is_not_given_to_a_model(self):
        write(self.one, 'renamed.txt', '-- PostgreSQL database dump\nsecret')
        task = self.task()
        self.verb('run', taskId=task['id'])
        self.assertEqual((self.work()['failed'], self.model.seen), (1, []))

    # 6: model-made tags
    def test_accepted_model_tags_are_found_by_a_tag_scope_and_stay_apart(self):
        write(self.one, 'a.txt', 'alpha, beta')
        write(self.one, 'b.txt', 'gamma')
        store = self.store()
        mine = store.create(store.identify(f'{ONE}/b.txt'))
        mine.add_tag('alpha')
        store.save(mine)

        class Tagger(FakeModel):
            def call(self, ref, request):
                return ModelResult('alpha, beta\nalpha')
        task_models.register_source('fake', Tagger())
        task = self.task(output={'kind': 'tags'}, scope={'type': 'item', 'path': f'{ONE}/a.txt'})
        self.verb('run', taskId=task['id'])
        self.work()
        scope = {'type': 'tag', 'tag': 'beta'}
        self.assertEqual(task_scope.resolve(self.store(), scope), [], 'a proposal is not yet a tag')
        store = self.store()
        record = store.load(f'{ONE}/a.txt')
        record.accept_proposal(record.proposals[0]['id'])
        store.save(record)
        kept = self.store().load(f'{ONE}/a.txt')
        entry = kept.machine_entry('tags')['active']
        self.assertEqual((entry['tags'], entry['model']), (['alpha', 'beta'], 'Fake reader'))
        self.assertEqual(kept.tags, [])
        self.assertEqual([e.path for e in task_scope.resolve(self.store(), scope)], [f'{ONE}/a.txt'])
        both = {'type': 'tag', 'tag': 'alpha'}
        self.assertEqual([e.path for e in task_scope.resolve(self.store(), both)], [f'{ONE}/a.txt', f'{ONE}/b.txt'])

    def test_model_tags_are_bounded_and_the_excess_is_noted(self):
        long = 'x' * (vault_record.MAX_TAG_CHARS + 1)
        fit = 'y' * vault_record.MAX_TAG_CHARS
        many = ', '.join(f't{n}' for n in range(vault_record.MAX_MODEL_TAGS + 5))
        write(self.one, 'a.txt')
        store = self.store()
        record = store.create(store.identify(f'{ONE}/a.txt'))
        record.add_machine_revision('tags', f'{long}, {fit}, {many}', model='m', instruction_version='t.1', input_digest='d')
        entry = record.machine_entry('tags')['active']
        self.assertEqual(len(entry['tags']), vault_record.MAX_MODEL_TAGS)
        self.assertEqual(entry['tags'][0], fit)
        self.assertEqual(entry['tags_dropped'], 7)
        record.add_machine_revision('tags', 'a, b', model='m', instruction_version='t.2', input_digest='d')
        self.assertNotIn('tags_dropped', record.machine_entry('tags')['active'])

    # 7: schedules
    def test_a_waiting_idle_task_waits_for_idle_and_a_person_can_override(self):
        write(self.one, 'a.txt')
        task = self.task(schedule='idle')
        self.model.issue = 'Fake reader is not on this Mac.'
        self.assertIsNone(self.verb('tick', idleSeconds=task_run_control.IDLE_AFTER_SECONDS)['started'])
        run = self.verb('list')[0]['lastRun']
        self.assertEqual(run['state'], 'waiting')
        self.model.issue = None
        self.assertIsNone(self.verb('tick', idleSeconds=5)['started'])
        self.assertEqual(self.manager.started, [])
        self.assertEqual(self.verb('tick', idleSeconds=task_run_control.IDLE_AFTER_SECONDS)['started'], run['runId'])
        self.work()
        self.verb('edit', taskId=task['id'], changes={'instruction': 'Again'})
        self.model.issue = 'Fake reader is not on this Mac.'
        self.assertIsNone(self.verb('tick', idleSeconds=task_run_control.IDLE_AFTER_SECONDS)['started'])
        self.model.issue = None
        started = len(self.manager.started)
        self.verb('run', taskId=task['id'])
        self.assertEqual(len(self.manager.started), started + 1, 'at no idle time at all')

    def test_a_waiting_run_a_schedule_started_ends_when_the_schedule_is_gone(self):
        write(self.one, 'a.txt')
        task = self.task(schedule='now')
        self.model.issue = 'Fake reader is not on this Mac.'
        self.verb('tick', idleSeconds=0)
        run = self.verb('list')[0]['lastRun']
        self.verb('edit', taskId=task['id'], changes={'schedule': 'manual'})
        self.model.issue = None
        self.assertIsNone(self.verb('tick', idleSeconds=0)['started'])
        self.assertEqual(self.verb('status', runId=run['runId'])['state'], 'stopped')


class ThroughJobManager(unittest.TestCase):
    def test_through_job_manager(self):
        """1,400 items through the real worker: paused, resumed, one failing, none repeated."""
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory).resolve()
            hooks, data = base / 'hooks', base / 'data'
            hooks.mkdir()
            data.mkdir()
            (hooks / 'sitecustomize.py').write_text(FAKE_PLANT)
            env = os.environ | dict(
                SESSION_SEARCH_DESKTOP='1', SESSION_SEARCH_DATA=str(data), SESSION_SEARCH_VAULT_INDEXES=str(base / 'indexes'),
                HOME=str(base), TEST_BASE=str(base), TEST_ITEMS=os.environ.get('TASK_TEST_ITEMS', '1400'), TEST_SECONDS='300',
                PYTHONPATH=os.pathsep.join((str(hooks), str(ROOT))), SESSION_SEARCH_TOKEN='synthetic', SESSION_SEARCH_VERSION='task-test')
            result = subprocess.run([sys.executable, '-B', '-c', textwrap.dedent(JOB_SCRIPT)], cwd=ROOT, env=env, text=True,
                                    capture_output=True, timeout=420)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


REVOKE_SCRIPT = '''
import os, time
from pathlib import Path
from unittest.mock import patch
import sqlite3
from fastapi.testclient import TestClient
from rag_worker.api import app
from rag_worker.desktop_api import manager
base = Path(os.environ['TEST_BASE'])
vault, folder, record = 'a' * 32, base / 'one', base / 'record'
folder.mkdir(); record.mkdir()
for n in range(50):
    (folder / f'{n:03}.txt').write_text('slow')
where = lambda path, **extra: dict(path=str(path), device=str(os.stat(path).st_dev), inode=str(os.stat(path).st_ino), **extra)
place = dict(record=where(record), folders=[where(folder, id='1' * 32)])
host = {'host': '127.0.0.1:8765', 'authorization': 'Bearer synthetic', 'origin': 'http://127.0.0.1:8765', 'x-mediawell-browse-control': 'c' * 64}
with TestClient(app, base_url='http://127.0.0.1:8765') as client:
    def task(verb, epoch=1, **args):
        return client.post('/api/browse-control/task', json=dict(vaultId=vault, epoch=epoch, verb=verb, args=args, **place), headers=host)
    def running():
        made = task('create', spec=dict(name='Read', instruction='Read', model=dict(source='fake', id='reader'), output=dict(kind='description'), scope=dict(type='vault')))
        assert made.status_code == 200, made.text
        run = task('run', taskId=made.json()['id']).json()
        assert run['state'] == 'starting', run
        deadline = time.monotonic() + 30
        while task('status', runId=run['runId']).json()['done'] < 1 and time.monotonic() < deadline:
            time.sleep(.02)
        return run['runId']
    assert client.post('/api/browse-control/index-open', json=dict(vaultId=vault), headers=host).status_code == 200
    run = running()
    assert manager.busy()
    # A failure to persist the disposable cache marker cannot mean the worker is still alive.
    with patch('rag_worker.vault_index.revoke_cache', side_effect=sqlite3.OperationalError('database or disk is full')):
        revoke = client.post('/api/browse-control/task-revoke', json=dict(vaultId=vault, epoch=2), headers=host)
        assert revoke.status_code == 200 and revoke.json()['revoked'], revoke.text
    assert not manager.busy(), 'revoked with the worker still alive'
    assert task('status', runId=run).status_code == 409, 'a place from before the change'
    assert task('status', epoch=2, runId=run).json()['state'] == 'paused'
    made = task('list', epoch=2).json()
    run = task('run', epoch=2, taskId=made[0]['id']).json()
    assert run['state'] == 'starting', run
    assert manager.busy()
    assert client.post('/api/browse-control/index-close', json=dict(vaultId=vault), headers=host).status_code == 200
    assert not manager.busy(), 'closed with the worker still alive'
    calls = (base / 'calls.txt').read_text().count('slow')
    time.sleep(.5)
    assert (base / 'calls.txt').read_text().count('slow') == calls, 'still reading after release'
    closed = task('run', epoch=2, taskId=made[0]['id'])
    assert closed.status_code == 409 and closed.json()['detail'] == 'This vault is not open.', closed.text
print('passed')
'''
SLOW_PLANT = FAKE_PLANT.replace("data = request.read().decode()", "data = request.read().decode(); time.sleep(.05)")


class RevocationThroughTheEngine(unittest.TestCase):
    def test_release_answers_only_once_the_worker_has_gone(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory).resolve()
            hooks = base / 'hooks'
            hooks.mkdir()
            (base / 'data').mkdir()
            (hooks / 'sitecustomize.py').write_text(SLOW_PLANT)
            env = os.environ | dict(SESSION_SEARCH_DESKTOP='1', SESSION_SEARCH_DATA=str(base / 'data'), SESSION_SEARCH_VAULT_INDEXES=str(base / 'indexes'),
                                    SESSION_SEARCH_TOKEN='synthetic', SESSION_SEARCH_VERSION='task-test', SESSION_SEARCH_PORT='8765', HOME=str(base),
                                    TEST_BASE=str(base), SESSION_SEARCH_BROWSE_CONTROL='c' * 64, PYTHONPATH=os.pathsep.join((str(hooks), str(ROOT))))
            result = subprocess.run([sys.executable, '-B', '-c', textwrap.dedent(REVOKE_SCRIPT)], cwd=ROOT, env=env, text=True, capture_output=True, timeout=180)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


class RouteTests(unittest.TestCase):
    def test_the_control_route_needs_the_capability_and_a_proper_place(self):
        script = textwrap.dedent('''
            import os
            from fastapi.testclient import TestClient
            from pathlib import Path
            from rag_worker.api import app
            base = Path(os.environ['TEST_BASE'])
            vault, folder, record = 'a' * 32, base / 'one', base / 'record'
            folder.mkdir(); record.mkdir()
            where = lambda path, **extra: dict(path=str(path), device=str(os.stat(path).st_dev), inode=str(os.stat(path).st_ino), **extra)
            body = dict(vaultId=vault, epoch=0, verb='create', record=where(record), folders=[where(folder, id='1' * 32)], args=dict(spec=dict(
                name='Read', instruction='Read', model=dict(source='multiwell', id='generation'), output=dict(kind='description'), scope=dict(type='vault'))))
            host = {'host': '127.0.0.1:8765', 'authorization': 'Bearer synthetic', 'origin': 'http://127.0.0.1:8765'}
            allowed = host | {'x-mediawell-browse-control': 'c' * 64}
            with TestClient(app, base_url='http://127.0.0.1:8765') as client:
                assert client.post('/api/browse-control/task', json=body, headers=host).status_code == 403
                closed = client.post('/api/browse-control/task', json=body, headers=allowed)
                assert closed.status_code == 409 and closed.json()['detail'] == 'This vault is not open.', closed.text
                assert client.post('/api/browse-control/index-open', json=dict(vaultId=vault), headers=allowed).status_code == 200
                made = client.post('/api/browse-control/task', json=body, headers=allowed)
                assert made.status_code == 200 and made.json()['review'] is True, made.text
                body['verb'] = 'nonsense'
                assert client.post('/api/browse-control/task', json=body, headers=allowed).status_code == 409
                assert client.post('/api/browse-control/task', json=dict(body, folders=[where(folder)]), headers=allowed).status_code == 422
                # A record read carries the stored folder ids and may have no folder here; nothing else may.
                read = dict(body, verb='itemRecord', args=dict(path='2' * 32 + '/away.jpg'), folders=[], members=['1' * 32, '2' * 32])
                away = client.post('/api/browse-control/task', json=read, headers=allowed)
                assert away.status_code == 200 and away.json()['original'] == 'away', away.text
                assert client.post('/api/browse-control/task', json=dict(read, members=None), headers=allowed).status_code == 422
                assert client.post('/api/browse-control/task', json=dict(body, verb='list', args={}, folders=[]), headers=allowed).status_code == 422
                assert client.post('/api/browse-control/task', json=dict(body, verb='list', args={}, members=['1' * 32]), headers=allowed).status_code == 422
            print('passed')
        ''')
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory).resolve()
            (base / 'data').mkdir()
            env = os.environ | dict(SESSION_SEARCH_DESKTOP='1', SESSION_SEARCH_DATA=str(base / 'data'), SESSION_SEARCH_VAULT_INDEXES=str(base / 'indexes'),
                                    SESSION_SEARCH_TOKEN='synthetic', SESSION_SEARCH_VERSION='task-test', SESSION_SEARCH_PORT='8765', HOME=str(base),
                                    TEST_BASE=str(base), SESSION_SEARCH_BROWSE_CONTROL='c' * 64, PYTHONPATH=str(ROOT))
            result = subprocess.run([sys.executable, '-B', '-c', script], cwd=ROOT, env=env, text=True, capture_output=True, timeout=120)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


class ProcessTriageTests(Base):
    def prepared(self, **changes):
        write(self.one, 'review.txt', 'Synthetic review source')
        task = self.verb('create', spec=spec(**changes))
        self.verb('run', taskId=task['id'])
        self.work()
        path = f'{ONE}/review.txt'
        proposal = self.verb('reviewItems', taskId=task['id'])['items'][0]['proposals'][0]
        proposal['review_revision'] = self.store().load(path)._base
        return task, path, proposal

    def test_review_edit_accept_preserves_attribution_and_person_content(self):
        task, path, proposal = self.prepared()
        store = self.store()
        record = store.load(path)
        record.set_tags(['personal category'])
        record.set_notes('A human note')
        store.save(record)
        proposal['review_revision'] = self.store().load(path)._base
        self.verb('decideProposal', taskId=task['id'], path=path, proposalId=proposal['id'], revision=proposal['review_revision'], action='edit', text='Corrected candidate')
        self.assertEqual(self.verb('reviewItems', taskId=task['id'])['items'][0]['proposals'][0]['edited_text'], 'Corrected candidate')
        proposal['review_revision'] = self.store().load(path)._base
        self.verb('decideProposal', taskId=task['id'], path=path, proposalId=proposal['id'], revision=proposal['review_revision'], action='accept')
        record = self.store().load(path)
        entry = record.machine_entry('description')['active']
        self.assertEqual(entry['text'], 'Corrected candidate')
        self.assertEqual(entry['model'], proposal['model'])
        self.assertEqual(entry['instruction_version'], proposal['instruction_version'])
        self.assertTrue(entry['edited_by_person'])
        self.assertEqual(record.tags, ['personal category'])
        self.assertEqual(record.notes, 'A human note')
        archive = self.verb('archiveItems')
        self.assertEqual(archive['items'][0]['description'], 'Corrected candidate')
        self.assertEqual(self.verb('archiveItems', tag='missing')['items'], [])
        self.assertEqual(self.verb('archiveItems', tag='personal category')['items'][0]['path'], path)
        self.assertEqual(self.verb('reviewItems', taskId=task['id'])['items'], [])

    def test_review_items_carry_the_person_note_read_only_and_bounded(self):
        task, path, proposal = self.prepared()
        self.assertEqual(self.verb('reviewItems', taskId=task['id'])['items'][0]['notes'], '')
        store = self.store()
        record = store.load(path)
        record.set_notes('Check the bridge against the map.')
        store.save(record)
        item = self.verb('reviewItems', taskId=task['id'])['items'][0]
        self.assertEqual(item['notes'], 'Check the bridge against the map.')
        self.assertNotIn('notesLimited', item)
        store = self.store()
        record = store.load(path)
        record.set_notes('n' * 2500)
        store.save(record)
        item = self.verb('reviewItems', taskId=task['id'])['items'][0]
        self.assertEqual(len(item['notes']), 2000)
        self.assertTrue(item['notesLimited'])
        self.assertEqual(self.store().load(path).notes, 'n' * 2500)

    def test_wrong_task_changed_original_and_duplicate_decision_refused(self):
        task, path, proposal = self.prepared()
        other = self.verb('create', spec=spec(name='Unrelated task'))
        self.assertEqual(self.verb('reviewItems', taskId=other['id'])['items'], [])
        with self.assertRaises(TaskError):
            self.verb('decideProposal', taskId=other['id'], path=path, proposalId=proposal['id'], revision=proposal['review_revision'], action='accept')
        write(self.one, 'review.txt', 'Changed synthetic source')
        with self.assertRaises(TaskError):
            self.verb('decideProposal', taskId=task['id'], path=path, proposalId=proposal['id'], revision=proposal['review_revision'], action='accept')
        self.assertIsNone(self.store().load(path).machine_entry('description'))

    def test_rejection_keeps_record_and_refuses_replay(self):
        task, path, proposal = self.prepared()
        self.verb('decideProposal', taskId=task['id'], path=path, proposalId=proposal['id'], revision=proposal['review_revision'], action='reject')
        self.assertEqual(self.store().load(path).proposals[0]['state'], 'rejected')
        with self.assertRaises(TaskError):
            self.verb('decideProposal', taskId=task['id'], path=path, proposalId=proposal['id'], revision=proposal['review_revision'], action='accept')

    def test_invalid_scope_and_review_values_refused(self):
        with self.assertRaises(TaskError):
            self.verb('create', spec=spec(scope={'type':'selection','paths':['../outside.txt']}))
        task, path, proposal = self.prepared()
        for text in ('', 'x' * 32001):
            with self.assertRaises(TaskError):
                self.verb('decideProposal', taskId=task['id'], path=path, proposalId=proposal['id'], revision=proposal['review_revision'], action='edit', text=text)
        with self.assertRaises(TaskError):
            self.verb('reviewItems', taskId=task['id'], offset=-1)

    def test_unseen_concurrent_edit_cannot_be_accepted(self):
        task, path, proposal = self.prepared()
        store = self.store()
        record = store.load(path)
        record.edit_proposal(proposal['id'], 'A concurrent unseen edit')
        store.save(record)
        with self.assertRaises(TaskError):
            self.verb('decideProposal', taskId=task['id'], path=path, proposalId=proposal['id'], revision=proposal['review_revision'], action='accept')
        self.assertIsNone(self.store().load(path).machine_entry('description'))

    def test_scope_runs_only_selected_sources_and_sample_comparison_stays_outside_record(self):
        write(self.one, 'chosen.txt', 'chosen')
        write(self.two, 'outside.txt', 'outside')
        task = self.verb('create', spec=spec(scope={'type':'selection','paths':[f'{ONE}/chosen.txt']}))
        self.verb('sample', taskId=task['id'], candidates=[{'model':FAKE,'instruction':'First'}, {'model':FAKE,'instruction':'Second'}])
        self.work()
        run_id = self.manager.started[-1]['run_id']
        sample = self.verb('sampleResults', runId=run_id)
        self.assertEqual([row['candidate'] for row in sample['items']], [0,1])
        self.assertTrue(all(row['path']==f'{ONE}/chosen.txt' for row in sample['items']))
        self.assertIsNone(self.store().load(f'{ONE}/chosen.txt'))
        self.verb('run', taskId=task['id'])
        self.work()
        self.assertIsNotNone(self.store().load(f'{ONE}/chosen.txt'))
        self.assertIsNone(self.store().load(f'{TWO}/outside.txt'))


class RunSummaryTests(Base):
    """The bounded reads behind the running and recovery views. They write nothing and hold no control lock."""

    def started(self, count=4, folder=None, **changes):
        for n in range(count):
            write(folder or self.one, f'{n}.txt')
        task = self.verb('create', spec=spec(**changes))
        run_id = self.verb('run', taskId=task['id'])['runId']
        return task, run_id

    def ledger(self, read, *args):
        with vault_store(self.place()):
            return read(*args)

    def summary(self, run_id, place=None):
        return handle(self.manager, place or self.place(), 'runSummary', {'runId': run_id})

    def test_a_person_pause_and_an_interruption_are_told_apart(self):
        task, run_id = self.started()
        calls = iter([False, False, True])
        self.work(cancelled=lambda: next(calls, True))
        self.assertEqual(self.summary(run_id), {'kept': 2, 'pending': 2, 'failed': 0, 'incomplete': 0, 'pausedBy': 'person', 'disconnected': 0, 'changedProposals': 0, 'changedPaths': [], 'compatible': True})

        other, crashed = self.started(2, self.two, name='Crashes')
        def crash(row, *args, **kwargs):
            raise SystemExit('power cut')
        with mock.patch.object(ledger, 'finish_item', crash), self.assertRaises(SystemExit):
            self.work(crashed)
        self.assertEqual(self.ledger(ledger.run, crashed)['state'], 'running')
        self.assertEqual(self.summary(crashed)['pausedBy'], 'interrupted')
        self.assertEqual(self.ledger(ledger.run, crashed)['state'], 'running', 'the summary is a read: it settles nothing')
        self.verb('status', runId=crashed)
        self.assertEqual(self.ledger(ledger.run, crashed)['reason'], task_run_control.INTERRUPTED)
        self.assertEqual(self.summary(crashed)['pausedBy'], 'interrupted')

        self.ledger(ledger.set_state, crashed, 'paused', task_execution.REVOKED)
        self.assertEqual(self.summary(crashed)['pausedBy'], 'access')
        self.ledger(ledger.set_state, crashed, 'paused', task_run_control.SEND_CANCELLED)
        self.assertEqual(self.summary(crashed)['pausedBy'], 'send-cancelled')
        self.ledger(ledger.set_state, crashed, 'finished')
        self.assertIsNone(self.summary(crashed)['pausedBy'])

    def test_waiting_items_in_a_folder_that_is_not_connected_are_counted(self):
        for n in range(2):
            write(self.one, f'{n}.txt')
        for n in range(3):
            write(self.two, f'{n}.txt')
        task = self.verb('create', spec=spec())
        run_id = self.verb('run', taskId=task['id'])['runId']
        self.work(cancelled=lambda: True)
        self.assertEqual(self.summary(run_id)['disconnected'], 0)
        whole = self.place()
        away = Place(VAULT, whole.record, whole.folders[:1])
        self.assertEqual(self.summary(run_id, away)['disconnected'], 3)
        self.assertEqual(self.summary(run_id, away)['pending'], 5)

    def test_changed_originals_under_proposals_are_counted_within_the_bound(self):
        task, run_id = self.started(3)
        self.work()
        self.assertEqual(self.summary(run_id)['changedProposals'], 0)
        write(self.one, '1.txt', 'changed synthetic text')
        self.assertEqual(self.summary(run_id)['changedProposals'], 1)
        with mock.patch.object(task_reports, 'CHANGES_CHECKED', 2):
            self.assertIsNone(self.summary(run_id)['changedProposals'], 'beyond the bound it is not checked')

    def test_the_changed_originals_are_named_only_when_the_check_ran(self):
        task, run_id = self.started(3)
        self.work()
        self.assertEqual(self.summary(run_id)['changedPaths'], [])
        write(self.one, '0.txt', 'changed synthetic text')
        write(self.one, '2.txt', 'changed again')
        seen = self.summary(run_id)
        self.assertEqual((seen['changedProposals'], seen['changedPaths']), (2, [f'{ONE}/0.txt', f'{ONE}/2.txt']))
        for limit in (('CHANGES_CHECKED', 2), ('SUMMARY_BYTES', 10)):
            with mock.patch.object(task_reports, *limit):
                seen = self.summary(run_id)
                self.assertEqual((seen['changedProposals'], seen['changedPaths']), (None, None), f'{limit[0]}: not checked names nothing')

    def test_a_run_that_no_longer_matches_its_task_says_so(self):
        """Review P1: Resume must not quietly become a fresh run under a changed task."""
        task, run_id = self.started()
        calls = iter([False, True])
        self.work(cancelled=lambda: next(calls, True))
        self.assertTrue(self.summary(run_id)['compatible'])
        self.verb('edit', taskId=task['id'], changes={'instruction': 'Describe it differently'})
        self.assertFalse(self.summary(run_id)['compatible'])
        self.assertEqual(self.ledger(ledger.run, run_id)['state'], 'paused', 'the summary stops nothing')

    def test_the_change_check_is_bounded_by_size_and_a_whole_summary_budget(self):
        """Review P2: an original past the fingerprint limit, or a summary past its byte budget, is not checked."""
        task, run_id = self.started(3)
        self.work()
        with mock.patch.object(task_records, 'FINGERPRINT_LIMIT', 3):
            self.assertIsNone(self.summary(run_id)['changedProposals'], 'an original larger than the limit is not read whole')
        with mock.patch.object(task_reports, 'SUMMARY_BYTES', 10):
            self.assertIsNone(self.summary(run_id)['changedProposals'], 'the summary stops reading at its budget')
        self.assertEqual(self.summary(run_id)['changedProposals'], 0)

    def test_summaries_of_the_same_run_at_the_same_time_read_the_originals_once(self):
        """Review P2: overlapping summaries share one reading instead of stacking in the thread pool."""
        import threading
        task, run_id = self.started(3)
        self.work()
        real, reads, gate = task_records._bounded_fingerprint, [], threading.Event()

        def slow(*args, **kwargs):
            reads.append(1)
            gate.wait(2)
            return real(*args, **kwargs)
        answers = []
        with mock.patch.object(task_records, '_bounded_fingerprint', slow):
            threads = [threading.Thread(target=lambda: answers.append(self.summary(run_id))) for _ in range(2)]
            for thread in threads:
                thread.start()
            time.sleep(.3)
            gate.set()
            for thread in threads:
                thread.join(10)
        self.assertEqual(len(answers), 2)
        self.assertEqual(answers[0], answers[1])
        self.assertEqual(len(reads), 3, 'three originals, read once between the two summaries')

    def test_a_summary_sharing_the_comparison_reads_its_own_run_state(self):
        """Review follow-up 2: the caller that joins a summary under way gets the run as it is now, not the leader's."""
        import threading
        task, run_id = self.started(3)
        self.work()
        self.ledger(ledger.set_state, run_id, 'running')     # no job behind it: read as interrupted
        real, reads, started, gate = task_records._bounded_fingerprint, [], threading.Event(), threading.Event()

        def slow(*args, **kwargs):
            reads.append(1)
            started.set()
            gate.wait(2)
            return real(*args, **kwargs)
        answers = {}
        with mock.patch.object(task_records, '_bounded_fingerprint', slow):
            first = threading.Thread(target=lambda: answers.__setitem__('first', self.summary(run_id)))
            first.start()
            started.wait(2)
            self.ledger(ledger.set_state, run_id, 'finished')
            second = threading.Thread(target=lambda: answers.__setitem__('second', self.summary(run_id)))
            second.start()
            time.sleep(.3)
            gate.set()
            first.join(10)
            second.join(10)
        # Both read the run after the shared comparison, when it had finished; before the fix the second got the
        # first's snapshot, taken while it still said running (interrupted).
        self.assertIsNone(answers['second']['pausedBy'], 'the second caller reads the run after it finished')
        self.assertIsNone(answers['first']['pausedBy'], 'so does the first: the run is read after the comparison')
        self.assertEqual(len(reads), 3, 'the originals are still compared once')

    def test_the_summary_deadline_holds_inside_one_original(self):
        """Review follow-up 3: the time budget is checked between chunks of an original, not only before it."""
        for n in range(3):
            write(self.one, f'{n}.txt', 'x' * 40)
        task = self.verb('create', spec=spec())
        run_id = self.verb('run', taskId=task['id'])['runId']
        self.work()
        ticks = iter(range(0, 10 ** 6))
        with mock.patch.object(task_records, 'HASH_CHUNK', 1), mock.patch.object(task_reports, 'SUMMARY_SECONDS', 8), mock.patch.object(task_records, '_clock', lambda: next(ticks) * .5):
            seen = self.summary(run_id)
        self.assertEqual((seen['changedProposals'], seen['changedPaths']), (None, None))
        self.assertEqual(self.summary(run_id)['changedProposals'], 0, 'without the deadline it is checked')

    def test_run_items_page_through_the_plan_and_refuse_other_runs(self):
        task, run_id = self.started(3)
        self.model.fail = {b'1.txt'}
        self.work()
        items = self.verb('runItems', runId=run_id)['items']
        self.assertEqual([(row['path'], row['state']) for row in items], [(f'{ONE}/0.txt', 'done'), (f'{ONE}/1.txt', 'failed'), (f'{ONE}/2.txt', 'done')])
        self.assertEqual(items[1]['reason'], 'The model could not read this one.')
        self.assertEqual(set(items[0]), {'path', 'state', 'reason'})
        self.assertEqual(len(self.verb('runItems', runId=run_id, offset=2)['items']), 1)
        for bad in (-1, '0', 1.5, 2 ** 63, 10 ** 30):    # Review P3: past signed 64 bits is refused before SQL
            with self.assertRaises(TaskError):
                self.verb('runItems', runId=run_id, offset=bad)
        foreign = self.ledger(ledger.new_run, task['id'], 'run', self.ledger(ledger.run, run_id)['plan'] | {'vault_id': 'b' * 32}, 'paused')
        for verb in ('runItems', 'runSummary'):
            with self.assertRaises(TaskError):
                self.verb(verb, runId=foreign)
            with self.assertRaises(TaskError):
                self.verb(verb, runId='missing')
            with self.assertRaises(TaskError):
                self.verb(verb, runId=run_id, vaultId='b' * 32)
            self.assertIn(verb, runner.READ_ONLY_VERBS)


class RunOwnershipTests(Base):
    """Every verb that names a run answers only for this vault's runs. Each vault keeps its runs in its own index, so
    another vault's run is reachable here only as a row that names that vault in its plan (an index copied or carried
    over). Such a run is refused exactly as a missing one is, and neither it nor the worker holding it is touched."""

    RUN_VERBS = ('status', 'pause', 'stop', 'failures', 'failureReasons', 'sampleResults', 'askStatus', 'grantSend', 'cancelSend')
    OTHER = 'b' * 32

    def setUp(self):
        super().setUp()
        self.record_b, self.three = self.base_path / 'record-b', self.base_path / 'three'
        for folder in (self.record_b, self.three):
            folder.mkdir()
        indexes.open(self.OTHER)
        self.addCleanup(indexes.close, self.OTHER)
        self.calls = []
        self.manager.pause = lambda: self.calls.append('pause')
        stop = self.manager.stop
        self.manager.stop = lambda: (self.calls.append('stop'), stop())

    def place_b(self):
        def where(path, **extra):
            seen = os.stat(path)
            return dict(path=str(path), device=str(seen.st_dev), inode=str(seen.st_ino), **extra)
        return Place(self.OTHER, where(self.record_b), (where(self.three, id='3' * 32),))

    @staticmethod
    def args(verb, run_id):
        return {'runId': run_id} | ({'nonce': 'n' * 64} if verb == 'grantSend' else {})

    def read(self, place, run_id):
        with indexes.using(place.vault_id):
            run = ledger.run(run_id)
            return run['state'], run['reason'], ledger.send_state(run_id), ledger.failure_reasons(run_id)

    def hold(self, run_id):
        """The worker is on this run, as `_holds` reads it."""
        self.manager.is_busy = True
        self.manager.started.append({'run_id': run_id})

    def test_a_run_naming_another_vault_is_refused_by_every_run_verb_and_left_alone(self):
        write(self.one, 'a.txt')
        task = self.verb('create', spec=spec())
        own = self.verb('run', taskId=task['id'])['runId']
        with vault_store(self.place()):
            plan = ledger.run(own)['plan'] | {'vault_id': self.OTHER}
            foreign = {state: ledger.new_run(task['id'], mode, plan, state)
                       for state, mode in (('running', 'run'), ('asking', 'run'), ('paused', 'sample'))}
        for verb in self.RUN_VERBS:
            for state, run_id in foreign.items():
                with self.subTest(verb=verb, state=state):
                    self.calls.clear()
                    self.hold(foreign['running'])
                    before = self.read(self.place(), run_id)
                    with self.assertRaises(TaskError) as refused:
                        self.verb(verb, **self.args(verb, run_id))
                    with self.assertRaises(TaskError) as missing:
                        self.verb(verb, **self.args(verb, '0' * 32))
                    self.assertEqual(str(refused.exception), str(missing.exception), 'refused as a missing run is, saying nothing more')
                    self.assertEqual(str(refused.exception), task_run_control.RUN_GONE)
                    self.assertEqual(self.read(self.place(), run_id), before, "the other vault's run is not changed")
                    self.assertEqual(self.calls, [], 'the worker holding it is neither paused nor stopped')
                    self.assertTrue(self.manager.busy())
        self.assertEqual(len(self.manager.started), 1 + len(self.RUN_VERBS) * len(foreign), 'nothing was started for it')

    def test_list_tick_and_run_neither_show_nor_act_on_a_run_naming_another_vault(self):
        write(self.one, 'a.txt')
        task = self.verb('create', spec=spec())
        with vault_store(self.place()):
            plan = task_execution._plan_of(self.OTHER, task, [task_execution._current(task)])
            foreign = {state: ledger.new_run(task['id'], 'run', plan, state) for state in ('running', 'queued', 'paused')}
        before = {run_id: self.read(self.place(), run_id) for run_id in foreign.values()}
        self.assertIsNone(self.verb('list')[0]['lastRun'], "another vault's run is not this task's last run")
        self.assertEqual(self.verb('tick', idleSeconds=10 ** 6), {'started': None}, 'nothing of its is settled or started')
        self.assertEqual(self.read(self.place(), foreign['running'])[:2], ('running', None), 'its orphaned running row is not settled here')
        self.assertEqual(self.manager.started, [])
        started = self.verb('run', taskId=task['id'])
        self.assertNotIn(started['runId'], foreign.values(), 'Run starts its own run rather than resuming that one')
        self.assertEqual(self.manager.started[-1]['run_id'], started['runId'])
        self.assertEqual(self.verb('list')[0]['lastRun']['runId'], started['runId'])
        self.assertEqual({run_id: self.read(self.place(), run_id) for run_id in foreign.values()}, before)

    def test_a_sample_does_not_reuse_the_items_of_another_vaults_sample(self):
        write(self.one, 'a.txt')
        task = self.verb('create', spec=spec())
        with vault_store(self.place()):
            plan = task_execution._plan_of(self.OTHER, task, [task_execution._current(task)])
            elsewhere = ledger.new_run(task['id'], 'sample', plan, 'finished')
            ledger.plan_items(elsewhere, [task_execution.Original(f'{ONE}/elsewhere.txt', 'text', 0, 0)], 1)
        sample = self.verb('sample', taskId=task['id'])['runId']
        self.work(sample)
        self.assertEqual([row['path'] for row in self.verb('sampleResults', runId=sample)['items']], [f'{ONE}/a.txt'])

    def test_another_vaults_failure_is_not_in_this_vaults_failures_receipts_or_retry(self):
        write(self.one, 'a.txt')
        task = self.verb('create', spec=spec())
        path = f'{ONE}/a.txt'
        with vault_store(self.place()):
            plan = task_execution._plan_of(self.OTHER, task, [task_execution._current(task)])
            elsewhere = ledger.new_run(task['id'], 'run', plan, 'finished')
            ledger.plan_items(elsewhere, [task_execution.Original(path, 'text', 0, 0)], 1)
            ledger.finish_item({'run_id': elsewhere, 'seq': 0, 'candidate': 0}, 'failed', 'Gone.')
            ledger.new_run(task['id'], 'sample', plan, 'finished')
            ledger.new_run(task['id'], 'run', plan, 'running')
        self.assertEqual(self.verb('outstandingFailures', taskId=task['id']), {'failures': []})
        self.assertEqual(self.verb('outstandingReasons', taskId=task['id']), [])
        self.assertEqual(self.verb('list')[0]['outstandingFailed'], 0)
        receipt = self.verb('receipt', taskId=task['id'])
        self.assertEqual((receipt['failed'], receipt['remaining'], receipt['everRan'], receipt['sampleOnly']), (0, 1, False, False))
        self.assertEqual(self.verb('receipts'), {'receipts': {task['id']: receipt}})
        with self.assertRaisesRegex(TaskError, task_run_control.RETRY_NOT_OUTSTANDING):
            self.verb('retryItems', taskId=task['id'], runId=None, paths=[path])
        with self.assertRaisesRegex(TaskError, task_run_control.RETRY_NOT_OUTSTANDING):
            self.verb('askRetry', taskId=task['id'], runId=None, paths=[path])
        self.assertEqual(self.manager.started, [], 'nothing was queued from it')

    def test_legacy_run_without_a_vault_keeps_its_receipt_and_failures(self):
        write(self.one, 'old.txt')
        task = self.verb('create', spec=spec())
        path = f'{ONE}/old.txt'
        with vault_store(self.place()):
            plan = task_execution._plan_of(self.place().vault_id, task, [task_execution._current(task)])
            del plan['vault_id']
            old = ledger.new_run(task['id'], 'run', plan, 'finished')
            ledger.plan_items(old, [task_execution.Original(path, 'text', 0, 0)], 1)
            ledger.finish_item({'run_id': old, 'seq': 0, 'candidate': 0}, 'failed', 'Could not read.')
            ledger.new_run(task['id'], 'run', plan | {'vault_id': self.OTHER}, 'finished')

        receipt = self.verb('receipt', taskId=task['id'])
        self.assertEqual((receipt['latestRun']['runId'], receipt['failed'], receipt['everRan']), (old, 1, True))
        self.assertEqual(self.verb('receipts'), {'receipts': {task['id']: receipt}})
        row = self.verb('list')[0]
        self.assertEqual((row['lastRun']['runId'], row['outstandingFailed']), (old, 1))
        failures = {'failures': [{'path': path, 'kind': 'text', 'reason': 'Could not read.'}]}
        reasons = [{'reason': 'Could not read.', 'count': 1}]
        self.assertEqual(self.verb('outstandingFailures', taskId=task['id']), failures)
        self.assertEqual(self.verb('outstandingReasons', taskId=task['id']), reasons)
        self.assertEqual(self.verb('status', runId=old), receipt['latestRun'])
        self.assertEqual(self.verb('failures', runId=old), failures)
        self.assertEqual(self.verb('failureReasons', runId=old), reasons)
        self.assertEqual(self.verb('runItems', runId=old)['items'][0]['path'], path)
        self.assertFalse(self.verb('runSummary', runId=old)['compatible'])
        with self.assertRaisesRegex(TaskError, task_run_control.RUN_GONE):
            self.verb('stop', runId=old)
        with vault_store(self.place()):
            self.assertEqual(ledger.run(old)['plan'], plan)

    def legacy_failed_run(self, task, paths):
        # The pre-vault-ID plan shape as stored in the index carried forward from alpha.13.
        plan = {'label': task['label'], 'review': task['review'], 'scope': task['scope'],
                'scope_digest': task_execution.scope_digest(task['scope']), 'paths': None,
                'candidates': [task_execution._current(task)], 'trigger': 'person'}
        with vault_store(self.place()):
            run_id = ledger.new_run(task['id'], 'run', plan, 'finished')
            ledger.plan_items(run_id, [task_execution.Original(path, 'text', 0, 0) for path in paths], 1)
            for seq in range(len(paths)):
                ledger.finish_item({'run_id': run_id, 'seq': seq, 'candidate': 0}, 'failed', 'Could not read.')
        return run_id, plan

    def test_retry_from_legacy_failures_makes_a_new_owned_run(self):
        for name in ('outstanding.txt', 'named.txt'):
            write(self.one, name)
        task = self.verb('create', spec=spec())
        paths = [f'{ONE}/outstanding.txt', f'{ONE}/named.txt']
        old, plan = self.legacy_failed_run(task, paths)

        for path, source in zip(paths, (None, old)):
            with self.subTest(source=source):
                args = {'taskId': task['id'], 'runId': source, 'paths': [path]}
                self.assertEqual(self.verb('askRetry', **args), {'asks': False})
                retry = self.verb('retryItems', **args)['runId']
                self.assertNotEqual(retry, old)
                self.assertEqual(self.work(retry)['done'], 1)
                with vault_store(self.place()):
                    new_plan = ledger.run(retry)['plan']
                    self.assertEqual((new_plan['vault_id'], new_plan['paths'], new_plan['retry_of']),
                                     (self.place().vault_id, [path], source))
                    self.assertEqual(ledger.run(old)['plan'], plan)
                    self.assertEqual(ledger.counts(old)['failed'], 2)

        self.assertEqual(self.verb('outstandingFailures', taskId=task['id']), {'failures': []})
        with self.assertRaisesRegex(TaskError, task_run_control.RETRY_NOT_OUTSTANDING):
            self.verb('retryItems', taskId=task['id'], runId=None, paths=paths)

    def test_retry_refuses_legacy_items_outside_the_checked_vault_folders(self):
        write(self.three, 'old.txt')
        task = self.verb('create', spec=spec())
        path = f"{self.place_b().folders[0]['id']}/old.txt"
        old, _ = self.legacy_failed_run(task, [path])
        for verb in ('askRetry', 'retryItems'):
            for run_id, refusal in ((None, task_run_control.RETRY_NOT_OUTSTANDING),
                                    (old, task_run_control.RETRY_NOT_FAILED)):
                with self.subTest(verb=verb, run_id=run_id), self.assertRaisesRegex(TaskError, refusal):
                    self.verb(verb, taskId=task['id'], runId=run_id, paths=[path])
        self.assertEqual(self.manager.started, [])
        with vault_store(self.place()):
            self.assertEqual([run['id'] for run in ledger.runs(task['id'])], [old])

    def test_a_valid_send_grant_for_another_vaults_run_is_refused(self):
        write(self.one, 'a.txt')
        task = self.verb('create', spec=spec())
        nonce = 'n' * 64
        with vault_store(self.place()):
            plan = task_execution._plan_of(self.OTHER, task, [task_execution._current(task)])
            asking = ledger.new_run(task['id'], 'run', plan, 'asking')
            ledger.prepared_send(asking, [], [])
            ledger.ask_send(asking, TaskRuns._digest(nonce), task_execution._binding(ledger.run(asking), []))
        before = self.read(self.place(), asking)
        self.assertEqual(before[2], 'asked')
        with self.assertRaisesRegex(TaskError, task_run_control.RUN_GONE):
            self.verb('grantSend', runId=asking, nonce=nonce)
        self.assertEqual(self.read(self.place(), asking), before, 'the grant is not taken')
        self.assertEqual(self.manager.started, [])

    def test_another_vaults_own_run_answers_under_its_grant_and_not_under_this_one(self):
        write(self.three, 'a.txt')
        b = self.place_b()
        task = handle(self.manager, b, 'create', {'spec': spec()})
        run_id = handle(self.manager, b, 'run', {'taskId': task['id']})['runId']
        sample = handle(self.manager, b, 'sample', {'taskId': task['id']})['runId']
        for verb in self.RUN_VERBS:
            target = sample if verb == 'sampleResults' else run_id
            with self.subTest(verb=verb, grant='this vault'):
                self.calls.clear()
                self.hold(run_id)
                before = self.read(b, target)
                with self.assertRaisesRegex(TaskError, task_run_control.RUN_GONE):
                    self.verb(verb, **self.args(verb, target))
                self.assertEqual((self.read(b, target), self.calls), (before, []))
        self.hold(run_id)
        self.assertEqual(handle(self.manager, b, 'status', {'runId': run_id})['runId'], run_id)
        self.assertEqual(handle(self.manager, b, 'failures', {'runId': run_id}), {'failures': []})
        self.assertEqual(handle(self.manager, b, 'failureReasons', {'runId': run_id}), [])
        self.assertEqual(handle(self.manager, b, 'sampleResults', {'runId': sample})['runId'], sample)
        self.assertTrue(handle(self.manager, b, 'askStatus', {'runId': run_id})['preparing'], 'its worker is on it')
        handle(self.manager, b, 'pause', {'runId': run_id})
        self.assertEqual(self.calls, ['pause'], "its own pause reaches the worker")
        self.assertEqual(handle(self.manager, b, 'stop', {'runId': run_id})['state'], 'stopped')
        self.assertEqual(self.calls, ['pause', 'stop'])
        self.assertEqual(handle(self.manager, b, 'cancelSend', {'runId': run_id})['state'], 'stopped')
        with self.assertRaisesRegex(TaskError, 'What this run would send changed'):
            handle(self.manager, b, 'grantSend', {'runId': run_id, 'nonce': 'n' * 64})


class ReceiptTests(Base):
    """Returning later: what a task's latest work left. Each item of the scope is counted once, so the counts add up."""

    def receipt(self, task):
        return self.verb('receipt', taskId=task['id'])

    def adds_up(self, seen):
        self.assertEqual(seen['completed'], seen['accepted'] + seen['awaiting'] + seen['rejected'])
        self.assertEqual(seen['scope'], seen['completed'] + seen['failed'] + seen['remaining'])

    def decide(self, task, path, action):
        proposal = next(p for p in self.store().load(path).pending_proposals() if p.get('task') == task['id'])
        self.verb('decideProposal', taskId=task['id'], path=path, proposalId=proposal['id'], revision=self.store().load(path)._base, action=action)

    def test_counts_add_up_with_accepted_rejected_waiting_failed_and_remaining(self):
        for n in range(6):
            write(self.one, f'{n}.txt')
        write(self.one, 'bad.txt')
        write(self.one, 'pic.png')                      # outside the scope: never counted
        self.model.fail = {b'bad.txt'}
        task = self.verb('create', spec=spec(scope={'type': 'kind', 'kinds': ['text']}))
        run_id = self.verb('run', taskId=task['id'])['runId']
        self.work()
        for n, action in ((0, 'accept'), (1, 'accept'), (2, 'edit'), (3, 'reject')):
            if action == 'edit':
                proposal = next(p for p in self.store().load(f'{ONE}/2.txt').pending_proposals())
                self.verb('decideProposal', taskId=task['id'], path=f'{ONE}/2.txt', proposalId=proposal['id'], revision=self.store().load(f'{ONE}/2.txt')._base, action='edit', text='Edited, still waiting')
            else:
                self.decide(task, f'{ONE}/{n}.txt', action)
        write(self.one, 'late.txt')                     # arrived after the run: remaining
        seen = self.receipt(task)
        self.assertEqual({k: seen[k] for k in ('scope', 'completed', 'accepted', 'awaiting', 'rejected', 'failed', 'remaining', 'sampleOnly', 'everRan', 'review')},
                         {'scope': 8, 'completed': 6, 'accepted': 2, 'awaiting': 3, 'rejected': 1, 'failed': 1, 'remaining': 1, 'sampleOnly': False, 'everRan': True, 'review': True})
        self.adds_up(seen)
        self.assertEqual((seen['latestRun']['runId'], seen['latestRun']['failed']), (run_id, 1))
        # Asking again for a rejected item moves it back to remaining; an item accepted and asked again by a new
        # version waits, and is counted once.
        self.verb('reask', taskId=task['id'], path=f'{ONE}/3.txt')
        self.verb('edit', taskId=task['id'], changes={'instruction': 'Describe it again'})
        write(self.one, 'bad.txt', 'readable now')
        self.model.fail = set()
        self.verb('run', taskId=task['id'])
        self.work()
        seen = self.receipt(task)
        self.adds_up(seen)
        self.assertEqual((seen['scope'], seen['failed'], seen['rejected'], seen['remaining']), (8, 0, 0, 0))
        self.assertEqual(seen['completed'], 8)

    def test_a_task_written_without_review_counts_as_accepted(self):
        for n in range(3):
            write(self.one, f'{n}.txt')
        task = self.verb('create', spec=spec(review=False))
        self.verb('run', taskId=task['id'])
        self.work()
        seen = self.receipt(task)
        self.assertEqual((seen['completed'], seen['accepted'], seen['awaiting'], seen['remaining'], seen['review']), (3, 3, 0, 0, False))
        self.adds_up(seen)

    def test_a_task_only_tried_on_a_sample_never_ran(self):
        for n in range(7):
            write(self.one, f'{n}.txt')
        saved = self.verb('create', spec=spec(name='Saved only'))
        seen = self.receipt(saved)
        self.assertEqual((seen['everRan'], seen['sampleOnly'], seen['latestRun'], seen['completed'], seen['remaining']), (False, False, None, 0, 7))
        task = self.verb('create', spec=spec())
        self.verb('sample', taskId=task['id'])
        self.work()
        self.assertEqual(self.records(), [], 'a sample adds nothing to the record')
        seen = self.receipt(task)
        self.assertEqual((seen['everRan'], seen['sampleOnly'], seen['latestRun'], seen['completed'], seen['failed'], seen['remaining']), (False, True, None, 0, 0, 7))
        self.adds_up(seen)

    def test_accepted_by_is_derived_per_task_from_the_instruction_version(self):
        write(self.one, 'a.txt')
        write(self.one, 'b.txt')
        first = self.verb('create', spec=spec(review=False))
        second = self.verb('create', spec=spec(name='Topics', review=False, output={'kind': 'field', 'name': 'Topics'}, scope={'type': 'item', 'path': f'{ONE}/a.txt'}))
        for task in (first, second):
            self.verb('run', taskId=task['id'])
            self.work()
        rows = {row.path: row for row in self.store().rebuild_all()[0]}
        self.assertEqual(rows[f'{ONE}/a.txt'].accepted_by, tuple(sorted({first['id']: 1, second['id']: 1}.items())))
        self.assertEqual(rows[f'{ONE}/b.txt'].accepted_by, ((first['id'], 1),))
        self.assertEqual(self.verb('coverage')['kinds']['text']['acceptedBy'], {first['id']: 2, second['id']: 1})
        self.assertEqual(self.receipt(second)['accepted'], 1)
        self.assertNotIn('accepted_by', (self.record / self.store().record_file(f'{ONE}/a.txt')).read_text(), 'derived: nothing new on disk')

    def test_receipt_is_a_read_that_writes_and_settles_nothing_and_refuses_what_it_does_not_know(self):
        for n in range(3):
            write(self.one, f'{n}.txt')
        task = self.verb('create', spec=spec())
        run_id = self.verb('run', taskId=task['id'])['runId']
        self.work(cancelled=iter([False, True]).__next__)
        with vault_store(self.place()):
            ledger.set_state(run_id, 'running')         # as if the worker vanished
        before = {str(p): p.read_bytes() for p in self.record.rglob('*') if p.is_file()}
        seen = self.receipt(task)
        self.adds_up(seen)
        self.assertEqual((seen['completed'], seen['awaiting'], seen['remaining']), (1, 1, 2))
        self.assertEqual({str(p): p.read_bytes() for p in self.record.rglob('*') if p.is_file()}, before)
        with vault_store(self.place()):
            self.assertEqual(ledger.run(run_id)['state'], 'running', 'a read settles no run')
        self.assertIn('receipt', runner.READ_ONLY_VERBS)
        self.assertEqual(runner.VERBS['receipt'], ('taskId',))
        for args in ({'taskId': 'missing'}, {}, {'taskId': task['id'], 'runId': run_id}, {'taskId': task['id'], 'vaultId': 'b' * 32}):
            with self.assertRaises(TaskError):
                handle(self.manager, self.place(), 'receipt', args)


class ReceiptReviewFixTests(Base):
    """Review of 0c9f71a..d6e929a: the receipt creates nothing in a fresh index, counts outstanding failures, and
    receipts of one task asked together share one walk."""
    receipt, adds_up = ReceiptTests.receipt, ReceiptTests.adds_up

    def ledger_objects(self):
        found = list(indexes._base.rglob('session-search.sqlite3'))
        self.assertEqual(len(found), 1)
        con = sqlite3.connect(found[0])
        try:
            return con.execute("SELECT count(*) FROM sqlite_master WHERE name LIKE 'task_%'").fetchone()[0]
        finally:
            con.close()

    def test_a_receipt_on_a_fresh_index_creates_no_ledger(self):
        write(self.one, 'a.txt')
        task = self.verb('create', spec=spec(name='Saved only'))
        before = self.ledger_objects()
        seen = self.receipt(task)
        self.assertEqual(self.verb('receipts'), {'receipts': {task['id']: seen}})
        self.assertEqual((seen['everRan'], seen['sampleOnly'], seen['latestRun'], seen['remaining']), (False, False, None, 1))
        self.assertEqual(self.ledger_objects(), before)
        self.assertEqual(before, 0, 'nothing had made the ledger yet')

    def test_batch_receipts_match_single_receipts_with_one_walk_and_ledger_read(self):
        write(self.one, 'a.txt')
        write(self.two, 'bad.txt')
        self.model.fail = {b'bad.txt'}
        whole = self.verb('create', spec=spec())
        self.verb('run', taskId=whole['id'])
        self.work()
        store = self.store()
        record = store.load(f'{ONE}/a.txt')
        record.set_tags(['kept'])
        store.save(record)
        tagged = self.verb('create', spec=spec(name='Tagged only', scope={'type': 'tag', 'tag': 'kept'}))
        self.verb('sample', taskId=tagged['id'])
        self.work()
        selected = self.verb('create', spec=spec(name='Missing item', scope={'type': 'item', 'path': f'{ONE}/missing.txt'}))
        expected = {task['id']: self.receipt(task) for task in (whole, tagged, selected)}
        self.assertEqual((expected[whole['id']]['awaiting'], expected[whole['id']]['failed']), (1, 1))
        self.assertEqual((expected[tagged['id']]['scope'], expected[tagged['id']]['sampleOnly']), (1, True))
        self.assertEqual(expected[selected['id']]['remaining'], 1)
        original_walks, record_walks = [], []
        originals, rebuild = RecordStore.originals, RecordStore.rebuild

        def walk_originals(store):
            original_walks.append(1)
            return originals(store)

        def walk_records(store):
            record_walks.append(1)
            return rebuild(store)

        with (mock.patch.object(RecordStore, 'originals', walk_originals),
              mock.patch.object(RecordStore, 'rebuild', walk_records),
              mock.patch.object(sqlite3, 'connect', wraps=sqlite3.connect) as connections):
            self.assertEqual(self.verb('receipts'), {'receipts': expected})
        self.assertEqual((len(original_walks), len(record_walks), connections.call_count), (1, 1, 1))
        self.assertIn('receipts', runner.READ_ONLY_VERBS)

    def test_batch_keeps_other_receipts_when_one_scope_cannot_be_read(self):
        write(self.one, 'a.txt')
        healthy = self.verb('create', spec=spec())
        unread = self.verb('create', spec=spec(name='Tagged', scope={'type': 'tag', 'tag': 'read later'}))
        expected = self.receipt(healthy)
        resolve = task_reports.resolve

        def unread_tag(store, scope, **kwargs):
            if scope['type'] == 'tag':
                raise TaskError('Synthetic unreadable scope')
            return resolve(store, scope, **kwargs)

        with mock.patch.object(task_reports, 'resolve', unread_tag):
            self.assertEqual(self.verb('receipts'), {'receipts': {
                healthy['id']: expected,
                unread['id']: {'error': 'MultiWell could not read what this task left.'},
            }})
            with self.assertRaisesRegex(TaskError, 'Synthetic unreadable scope'):
                self.receipt(unread)

    def test_batch_refuses_if_access_changes_while_a_task_is_read(self):
        self.verb('create', spec=spec())
        place = self.place()

        def access_changed(*args, **kwargs):
            runner._fences[VAULT] = place.epoch + 1
            raise TaskError('Synthetic unreadable scope')

        with mock.patch.dict(runner._fences), mock.patch.object(task_reports, 'resolve', access_changed):
            with self.assertRaisesRegex(TaskError, "This vault's folders changed"):
                handle(self.manager, place, 'receipts', {})

    def test_failed_is_the_outstanding_failures_so_a_retry_that_works_clears_them(self):
        for name in ('a', 'b', 'c'):
            write(self.one, f'{name}.txt')
        self.model.fail = {b'b.txt', b'c.txt'}
        task = self.verb('create', spec=spec())
        run_id = self.verb('run', taskId=task['id'])['runId']
        self.work()
        seen = self.receipt(task)
        self.assertEqual((seen['failed'], seen['awaiting'], seen['remaining']), (2, 1, 0))
        self.model.fail = {b'c.txt'}
        retry = self.verb('retryItems', taskId=task['id'], runId=run_id, paths=[f'{ONE}/b.txt'])['runId']
        self.work(retry)
        seen = self.receipt(task)
        self.adds_up(seen)
        self.assertEqual(seen['latestRun']['runId'], retry)
        self.assertEqual((seen['failed'], seen['awaiting'], seen['completed']), (1, 2, 2), 'c failed in the first run and is still outstanding')

    def test_receipts_of_one_task_asked_together_share_one_walk(self):
        for n in range(3):
            write(self.one, f'{n}.txt')
        task = self.verb('create', spec=spec())
        walks, gate = [], threading.Event()
        real = task_reports.TaskReceipts._receipt_states

        def slow(runs, asked):
            walks.append(asked['id'])
            gate.wait(5)
            return real(runs, asked)
        answers = []
        with mock.patch.object(task_reports.TaskReceipts, '_receipt_states', slow):
            threads = [threading.Thread(target=lambda: answers.append(self.receipt(task))) for _ in range(2)]
            for thread in threads:
                thread.start()
            time.sleep(.3)
            gate.set()
            for thread in threads:
                thread.join(10)
        self.assertEqual(len(answers), 2)
        self.assertEqual(walks, [task['id']], 'one walk for both')
        self.assertEqual(answers[0], answers[1])


class ReceiptMomentTests(Base):
    decide = ReceiptTests.decide

    def test_receipts_retry_after_an_accept_and_an_original_arriving_between_walks(self):
        for verb in ('receipt', 'receipts'):
            with self.subTest(verb=verb):
                original = f'{verb}/pending.txt'
                write(self.one, original)
                task = self.verb('create', spec=spec(name=verb, scope={'type': 'folder', 'path': f'{ONE}/{verb}'}))
                self.verb('run', taskId=task['id'])
                self.work()
                rebuild = RecordStore.rebuild
                changed = False

                def accept_and_add(store):
                    nonlocal changed
                    if not changed:
                        changed = True
                        self.decide(task, f'{ONE}/{original}', 'accept')
                        write(self.one, f'{verb}/new.txt')
                    return rebuild(store)

                args = {'taskId': task['id']} if verb == 'receipt' else {}
                with mock.patch.object(RecordStore, 'rebuild', accept_and_add):
                    answer = self.verb(verb, **args)
                fresh = self.verb(verb, **args)
                self.assertEqual(answer, fresh)
                card = answer if verb == 'receipt' else answer['receipts'][task['id']]
                self.assertEqual((card['scope'], card['accepted'], card['remaining']), (2, 1, 1))

    def test_receipts_report_originals_still_changing_after_one_retry(self):
        write(self.one, 'folder/first.txt')
        task = self.verb('create', spec=spec())
        rebuild = RecordStore.rebuild
        changes = []

        def add_original(store):
            changes.append(len(changes))
            write(self.one, f'folder/late-{changes[-1]}.txt')
            return rebuild(store)

        with mock.patch.object(RecordStore, 'rebuild', add_original):
            answer = self.verb('receipts')
        self.assertIs(answer.get('changing'), True)
        self.assertEqual(len(changes), 2)
        self.assertEqual(answer['receipts'][task['id']]['remaining'], 2)

    def test_running_vault_lists_originals_once_with_no_change_notice(self):
        write(self.one, 'first.txt')
        task = self.verb('create', spec=spec())
        run_id = self.verb('run', taskId=task['id'])['runId']
        self.work()
        with indexes.using(VAULT):
            ledger.set_state(run_id, 'running')
        rebuild = RecordStore.rebuild
        walks = []

        def add_original(store):
            walks.append(1)
            write(self.one, f'new-{len(list(self.one.iterdir()))}.txt')
            return rebuild(store)

        with mock.patch.object(RecordStore, 'rebuild', add_original):
            for verb, args in [('receipt', {'taskId': task['id']}), ('receipts', {})]:
                with self.subTest(verb=verb):
                    walks.clear()
                    result = self.verb(verb, **args)
                    card = result if verb == 'receipt' else result['receipts'][task['id']]
                    self.assertEqual(card['latestRun']['state'], 'running')
                    self.assertNotIn('changing', result)
                    self.assertEqual(len(walks), 1)

    def test_ledger_replacement_on_both_opens_leaves_cards_unreadable(self):
        write(self.one, 'first.txt')
        task = self.verb('create', spec=spec())
        self.verb('run', taskId=task['id'])
        self.work()
        path = next(indexes._base.rglob('session-search.sqlite3'))
        for verb, args in [('receipt', {'taskId': task['id']}), ('receipts', {})]:
            with self.subTest(verb=verb):
                # Keep the displaced inodes for both attempts so neither identity can be reused.
                opens = []
                def replace_on_open(*_args, **_kwargs):
                    moved = self.base_path / f'{verb}-{len(opens)}.sqlite3'
                    path.rename(moved)
                    opens.append(moved)
                    path.touch()
                    raise sqlite3.OperationalError('unable to open database file')

                with mock.patch.object(sqlite3, 'connect', replace_on_open):
                    if verb == 'receipt':
                        with self.assertRaisesRegex(TaskError, 'could not read what this task left'):
                            self.verb(verb, **args)
                    else:
                        result = self.verb(verb, **args)
                        self.assertEqual(result, {'receipts': {
                            task['id']: {'error': 'MultiWell could not read what this task left.'},
                        }})
                self.assertEqual(len(opens), 2)

    def test_receipt_rechecks_a_record_changed_after_it_was_parsed(self):
        write(self.one, 'a.txt')
        task = self.verb('create', spec=spec())
        self.verb('run', taskId=task['id'])
        self.work()
        rebuild = RecordStore.rebuild
        walks = []

        def accept_after_read(store):
            walks.append(1)
            yield from rebuild(store)
            if len(walks) == 1:
                self.decide(task, f'{ONE}/a.txt', 'accept')

        with mock.patch.object(RecordStore, 'rebuild', accept_after_read):
            answer = self.verb('receipt', taskId=task['id'])
        self.assertEqual((answer['accepted'], answer['awaiting'], len(walks)), (1, 0, 2))

    def test_single_receipt_rechecks_a_ledger_change_without_a_file_change(self):
        write(self.one, 'a.txt')
        task = self.verb('create', spec=spec())
        run_id = self.verb('run', taskId=task['id'])['runId']
        self.work()
        rebuild = RecordStore.rebuild
        walks = []

        def pause_during_walk(store):
            walks.append(1)
            if len(walks) == 1:
                ledger.set_state(run_id, 'paused')
            return rebuild(store)

        with mock.patch.object(RecordStore, 'rebuild', pause_during_walk):
            answer = self.verb('receipt', taskId=task['id'])
        self.assertEqual(answer['latestRun']['state'], 'paused')
        self.assertEqual(len(walks), 2)


class FilesRecordTests(Base):
    """What Files reads of a record: itemRecord and recordStates, read only, bounded and fenced to the folders."""

    def verb(self, verb, here=(ONE, TWO), **args):
        """A record read as main sends it: the folders that are here, and the ids of every stored folder."""
        place = self.place()
        return handle(self.manager, Place(place.vault_id, place.record, tuple(f for f in place.folders if f['id'] in here), place.epoch, (ONE, TWO)), verb, args)

    def recorded(self, rel='Canal-01.jpg', data='synthetic picture bytes'):
        write(self.one, rel, data)
        path = f'{ONE}/{rel}'
        store = self.store()
        record = store.create(store.identify(path))
        digest = record.meta['fingerprint']
        record.add_machine_revision('description', 'A footbridge crosses a canal.', model='fake-reader', instruction_version='describe.1',
                                    input_digest=digest, generated_at='2026-11-10T09:00:00Z')
        record.add_machine_revision('tags', 'bridge, canal', model='fake-reader', instruction_version='tags.1', input_digest=digest)
        record.propose('scanned-text', 'NO ENTRY', model='fake-reader', instruction_version='scans.1', input_digest=digest, task='scans')
        record.set_tags(['my walk'])
        record.set_notes('Taken on the towpath.')
        store.save(record)
        return path

    def test_accepted_entries_and_proposals_stay_separate(self):
        path = self.recorded()
        seen = self.verb('itemRecord', path=path)
        self.assertEqual([entry['field'] for entry in seen['accepted']], ['description', 'tags'])
        self.assertEqual(seen['accepted'][0], {'field': 'description', 'text': 'A footbridge crosses a canal.', 'model': 'fake-reader', 'provider': None,
                                               'instructionVersion': 'describe.1', 'generatedAt': '2026-11-10T09:00:00Z'})
        self.assertNotIn('NO ENTRY', json.dumps(seen['accepted']))
        self.assertEqual(seen['pending'], 1)
        self.assertEqual(seen['pendingTasks'], [{'taskId': 'scans', 'count': 1}])
        self.assertEqual((seen['kind'], seen['original'], seen['checked'], seen['shortened']), ('image', 'available', True, False))
        self.assertEqual(seen['revision'], self.store().load(path)._base)
        self.assertEqual(self.verb('recordStates', paths=[path, f'{ONE}/none.jpg']), {path: {'fields': ['description', 'tags'], 'pending': 1}, f'{ONE}/none.jpg': {'fields': [], 'pending': 0}})

    def test_waiting_proposals_name_their_tasks_most_first(self):
        path = self.recorded()
        store = self.store()
        record = store.load(path)
        digest = record.meta['fingerprint']
        record.propose('summary', 'A walk.', model='fake-reader', instruction_version='sum.1', input_digest=digest, task='summaries')
        record.propose('topics', 'canal', model='fake-reader', instruction_version='topics.1', input_digest=digest, task='summaries')
        record.propose('caption', 'No task.', model='fake-reader', instruction_version='cap.1', input_digest=digest)
        store.save(record)
        seen = self.verb('itemRecord', path=path)
        self.assertEqual(seen['pending'], 4)
        self.assertEqual(seen['pendingTasks'], [{'taskId': 'summaries', 'count': 2}, {'taskId': 'scans', 'count': 1}])

    def test_person_tags_and_notes_stay_apart_from_machine_tags(self):
        seen = self.verb('itemRecord', path=self.recorded())
        self.assertEqual(seen['tags'], {'person': ['my walk'], 'machine': ['bridge', 'canal']})
        self.assertEqual(seen['notes'], 'Taken on the towpath.')

    def test_an_item_without_a_record_says_so(self):
        write(self.one, 'Street-02.jpg', 'street')
        seen = self.verb('itemRecord', path=f'{ONE}/Street-02.jpg')
        self.assertEqual((seen['accepted'], seen['pending'], seen['pendingTasks'], seen['revision'], seen['original']), ([], 0, [], None, 'available'))
        self.assertEqual(seen['tags'], {'person': [], 'machine': []})

    def test_text_is_capped_and_says_so(self):
        path = self.recorded()
        store = self.store()
        record = store.load(path)
        record.set_notes('n' * 5000)
        store.save(record)
        seen = self.verb('itemRecord', path=path)
        self.assertEqual(len(seen['notes']), task_records.ITEM_TEXT)
        self.assertTrue(seen['shortened'])

    def test_a_path_outside_the_folders_is_refused(self):
        path = self.recorded()
        for outside in ('../one/Canal-01.jpg', f'{"3" * 32}/Canal-01.jpg', f'/{ONE}/Canal-01.jpg', '_multiwell/tasks.md', ONE, f'{ONE}/../{TWO}/x.jpg', None, 7, 'x' * 5000):
            with self.assertRaises(TaskError, msg=outside):
                self.verb('itemRecord', path=outside)
            with self.assertRaises(TaskError, msg=outside):
                self.verb('recordStates', paths=[path, outside])
        with self.assertRaises(TaskError):
            self.verb('itemRecord')
        with self.assertRaises(TaskError):
            self.verb('recordStates', paths=[path] * 121)
        with self.assertRaises(TaskError):
            self.verb('recordStates', paths=path)
        with self.assertRaises(TaskError):
            self.verb('itemRecord', path=path, extra=1)

    def test_a_missing_or_changed_original_still_returns_its_record(self):
        path = self.recorded()
        write(self.one, 'Canal-01.jpg', 'other bytes')
        self.assertEqual(self.verb('itemRecord', path=path)['original'], 'changed')
        (self.one / 'Canal-01.jpg').unlink()
        seen = self.verb('itemRecord', path=path)
        self.assertEqual(seen['original'], 'missing')
        self.assertEqual(seen['accepted'][0]['text'], 'A footbridge crosses a canal.')
        self.assertEqual(self.verb('recordStates', paths=[path])[path]['fields'], ['description', 'tags'])

    def test_a_record_stays_readable_when_its_folder_is_away(self):
        path = self.recorded()
        before = self.tree()
        for here in ((TWO,), ()):     # one folder away, then every folder away
            seen = self.verb('itemRecord', here=here, path=path)
            self.assertEqual((seen['original'], seen['checked']), ('away', False))
            self.assertEqual(seen['accepted'][0]['text'], 'A footbridge crosses a canal.')
            self.assertEqual(self.verb('recordStates', here=here, paths=[path])[path], {'fields': ['description', 'tags'], 'pending': 1})
        self.assertEqual(self.tree(), before)
        with self.assertRaises(TaskError):
            self.verb('itemRecord', here=(), path=f'{"3" * 32}/Canal-01.jpg')

    def test_only_record_reads_take_the_stored_folders(self):
        place = self.place()
        with self.assertRaises(TaskError):
            handle(self.manager, place, 'itemRecord', {'path': f'{ONE}/Canal-01.jpg'})
        with self.assertRaises(TaskError):
            handle(self.manager, Place(place.vault_id, place.record, place.folders, place.epoch, (ONE, TWO)), 'list', {})
        with self.assertRaises(TaskError):   # a folder here that main did not name as stored
            handle(self.manager, Place(place.vault_id, place.record, place.folders, place.epoch, (ONE,)), 'itemRecord', {'path': f'{ONE}/Canal-01.jpg'})

    def test_the_comparison_reads_at_most_the_budget_and_says_when_it_did_not_check(self):
        path = self.recorded(data='x' * 64)
        with mock.patch.object(task_records, 'FINGERPRINT_LIMIT', 16):
            self.assertEqual([self.verb('itemRecord', path=path)[key] for key in ('original', 'checked')], ['available', False])
        real = RecordStore.opened
        reads, opened = [], []

        @contextmanager
        def growing(store, rel):
            with real(store, rel) as found:
                opened.append(found[0])
                with open(self.one / 'Canal-01.jpg', 'ab') as grow:    # grows after it was opened and measured
                    grow.write(b'y' * 4096)
                yield found
        original_read = os.read
        def counted(fd, size):
            data = original_read(fd, size)
            if fd in opened:
                reads.append(len(data))
            return data
        with mock.patch.object(task_records, 'FINGERPRINT_LIMIT', 1024), mock.patch.object(RecordStore, 'opened', growing), mock.patch.object(task_records.os, 'read', counted):
            seen = self.verb('itemRecord', path=path)
        self.assertEqual((seen['original'], seen['checked']), ('available', False), 'a file that grows is not called changed')
        self.assertTrue(opened and reads, 'the original was read on the descriptor that was opened')
        self.assertLessEqual(sum(reads), 1025, 'the read stops at the budget')

    def test_reads_take_no_control_lock_and_write_nothing(self):
        self.assertLessEqual({'itemRecord', 'recordStates'}, runner.READ_ONLY_VERBS)
        path = self.recorded()
        before = {str(p): p.read_bytes() for p in self.record.rglob('*') if p.is_file()}
        self.verb('itemRecord', path=path)
        self.verb('recordStates', paths=[path])
        self.assertEqual({str(p): p.read_bytes() for p in self.record.rglob('*') if p.is_file()}, before)

if __name__ == '__main__':
    unittest.main()
