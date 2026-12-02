"""Review count persistence through the task runner, using only invented files."""
from concurrent.futures import ThreadPoolExecutor, TimeoutError
from contextlib import closing, contextmanager
from dataclasses import replace
from hashlib import sha256
import inspect
import os
import sqlite3
from threading import Event
import time
from unittest.mock import patch

from PIL import Image

from rag_worker import review_cache, task_records, task_run_control, task_runner, vault_record
from rag_worker.recognition import READ_TEXT, recognition_result
from rag_worker.review_cache import DiskReviewFacts
from rag_worker.storage import CATALOGUE
from rag_worker.task_store import TaskError
from rag_worker.vault_index import VaultIndexes
from rag_worker.vault_record import RecordStore
from tests.fixtures.review_count import seed_records
from tests.test_review_count import discard_in_place
from tests.test_task_runner import Base, ONE, TWO, VAULT, spec


OTHER_VAULT = 'b' * 32


def record_path(index):
    return f'{ONE}/Z-review-{index:06}.png.md'


def identified(path, **extra):
    st = path.stat()
    return dict(path=str(path), device=str(st.st_dev), inode=str(st.st_ino), **extra)


class DiskReviewCountTests(Base):
    def setUp(self):
        super().setUp()
        self.enterContext(patch.object(task_runner, '_fences', {}))
        self.enterContext(patch('rag_worker.review_counts.time_ns', return_value=time.time_ns() + 10**12))
        self.place_epoch = 0

    def place(self):
        return replace(super().place(), epoch=self.place_epoch)

    @property
    def index_root(self):
        return self.base_path / 'indexes' / VAULT

    @contextmanager
    def fresh_manager(self):
        fresh = VaultIndexes(self.base_path / 'indexes')
        with (patch.object(task_runner, 'indexes', fresh),
              patch.object(task_records, 'indexes', fresh),
              patch.object(task_run_control, 'indexes', fresh)):
            fresh.open(VAULT)
            yield fresh

    @contextmanager
    def recording_reads(self, expected):
        bodies, parses = [], []
        read, parse = vault_record._read_file, RecordStore._parse_item

        def read_file(parent, name, *args, **kwargs):
            if kwargs.get('stamped'):
                bodies.append(name)
            return read(parent, name, *args, **kwargs)

        def parse_item(store, parts, raw):
            parses.append('/'.join(parts))
            return parse(store, parts, raw)

        with patch.object(vault_record, '_read_file', read_file), patch.object(RecordStore, '_parse_item', parse_item):
            yield
        self.assertCountEqual(bodies, [path.rsplit('/', 1)[-1] for path in expected])
        self.assertCountEqual(parses, expected)

    def library(self, records=3, pending=3, scope=None):
        task = self.verb('create', spec=spec(output={'kind': READ_TEXT}, **({'scope': scope} if scope else {})))['id']
        seed_records(self.record, self.one, ONE, records=records, pending=pending, task=task)
        return task

    def count(self, task):
        return self.verb('reviewCount', taskId=task)['waitingTotal']

    def cached_paths(self, vault=VAULT, *, eligible=True):
        root = self.index_root.with_name(vault)
        with closing(sqlite3.connect(root / review_cache.CACHE_FILE)) as db:
            if eligible:
                return [row[0] for row in db.execute(
                    """SELECT path FROM facts JOIN basis USING(generation)
                       WHERE version=? AND authority=? ORDER BY path""",
                    (review_cache.CACHE_VERSION, review_cache._authority(root)),
                )]
            return db.execute('SELECT * FROM facts ORDER BY scope,path').fetchall()

    @contextmanager
    def held_batch(self, call):
        reached, release = Event(), Event()
        upsert = DiskReviewFacts.upsert

        def hold(cache, rows, publication):
            reached.set()
            if not release.wait(10):
                raise RuntimeError('Test did not release the Review batch.')
            return upsert(cache, rows, publication)

        with patch.object(DiskReviewFacts, 'upsert', hold), ThreadPoolExecutor(max_workers=1) as pool:
            old = pool.submit(call)
            try:
                self.assertTrue(reached.wait(10), 'scan reached its batch before publication')
                yield old, release
            finally:
                release.set()

    def worker_reads(self, task, photos):
        def read(ref, request):
            return recognition_result(request, 'A new reading', engine='Fixture', model_id=ref.id,
                                      model_name='Fixture', instruction_revision='fixture-1')

        info = replace(self.model.info(None), outputs=frozenset({READ_TEXT}))
        with patch.object(self.model, 'info', return_value=info), patch.object(self.model, 'call', side_effect=read):
            for index, photo in enumerate(photos):
                if index:
                    self.verb('edit', taskId=task, changes={'scope': {'type': 'item', 'path': photo}})
                self.verb('run', taskId=task)
                self.assertEqual(self.work()['done'], 1)

    def worker_story(self):
        photos = ['A-new.png', 'A-second.png']
        for photo in photos:
            Image.new('RGB', (32, 32), 'white').save(self.one / photo)
        paths = [f'{ONE}/{photo}' for photo in photos]
        task = self.library(records=60, scope={'type': 'item', 'path': paths[0]})
        self.assertEqual(self.count(task), 3)
        self.worker_reads(task, paths)
        edited = 'Z-review-000001.png.md'
        discard_in_place(self.record / ONE / edited)
        return task, [*(path + '.md' for path in paths), f'{ONE}/{edited}']

    def test_worker_results_and_external_edit_survive_fresh_manager(self):
        task, changed = self.worker_story()
        with self.fresh_manager() as reopened:
            with self.recording_reads(changed):
                self.assertEqual(self.count(task), 4)
            reopened.close(VAULT)
            reopened.open(VAULT)
            with self.recording_reads([]):
                self.assertEqual(self.count(task), 4)
        with self.fresh_manager() as switched:
            with self.recording_reads([]):
                self.assertEqual(self.count(task), 4)
            other_source, other_records = self.base_path / 'other-source', self.base_path / 'other-records'
            other_source.mkdir()
            other_records.mkdir()
            other = task_runner.Place(OTHER_VAULT, identified(other_records), (identified(other_source, id=ONE),))
            switched.open(OTHER_VAULT)
            with patch.object(self, 'place', return_value=other):
                other_task = self.verb('create', spec=spec(output={'kind': READ_TEXT}))['id']
                seed_records(other_records, other_source, ONE, records=1, pending=0, task=other_task)
                with self.recording_reads([record_path(0)]):
                    self.assertEqual(self.count(other_task), 0)
                self.assertEqual(self.cached_paths(OTHER_VAULT), [record_path(0)])
            self.assertIn(VAULT, switched.opened())
            switched.open(VAULT)
            with self.recording_reads([]):
                self.assertEqual(self.count(task), 4)

            # The old A request has already checked every folder and parsed the
            # new record. Closing and reopening still must stop publication.
            added = f'{ONE}/A-third.png.md'
            raw = (self.record / record_path(0)).read_bytes()
            (self.record / added).write_bytes(raw.replace(b'Z-review-000000.png', b'A-third.png'))
            before = self.cached_paths(eligible=False)
            for boundary in ('switch', 'reopen'):
                with self.subTest(boundary=boundary), self.held_batch(lambda: self.count(task)) as (old, release):
                    if boundary == 'switch':
                        switched.open(OTHER_VAULT)
                    else:
                        switched.close(VAULT)
                    switched.open(VAULT)
                    release.set()
                    with self.assertRaisesRegex(TaskError, 'folders changed'):
                        old.result(timeout=10)
                self.assertEqual(self.cached_paths(eligible=False), before)
            with self.recording_reads([added]):
                self.assertEqual(self.count(task), 5)

    def test_modified_time_would_miss_same_size_external_edit(self):
        def modified_time(st):
            return st.st_size, st.st_mtime_ns, st.st_ino, st.st_dev

        with patch.object(vault_record, '_review_stamp', modified_time):
            task, _ = self.worker_story()
            with self.fresh_manager():
                self.assertEqual(self.count(task), 5)

    def test_recent_coarse_stamp_is_never_written_to_disk(self):
        task = self.library(records=1, pending=1)
        changed = self.record / record_path(0)
        before = changed.stat()
        tick = 2_000_000_000
        bucket = before.st_ctime_ns // tick * tick

        def coarse(st):
            return st.st_size, bucket, st.st_ino, st.st_dev

        with patch.object(vault_record, '_review_stamp', coarse):
            with (patch('rag_worker.review_counts.time_ns', return_value=bucket + tick - 1),
                  self.recording_reads([record_path(0)])):
                self.assertEqual(self.count(task), 1)
            self.assertEqual(self.cached_paths(eligible=False), [])
            discard_in_place(changed)
            self.assertEqual(coarse(changed.stat()), coarse(before))
            with (patch('rag_worker.review_counts.time_ns', return_value=bucket + tick + 1),
                  self.fresh_manager(), self.recording_reads([record_path(0)])):
                self.assertEqual(self.count(task), 0)
            self.assertEqual(self.cached_paths(), [record_path(0)])

    def test_revoke_rebuild_and_format_reset_fence_a_prepared_batch(self):
        task = self.library()
        paths = [record_path(n) for n in range(3)]
        edited = self.record / paths[0]
        unseen = self.record / paths[2]
        parked = self.base_path / 'parked'
        with self.fresh_manager() as active:
            for reset in ('revoke', 'rebuild', 'version', 'revoke-unselected'):
                with self.subTest(reset=reset):
                    active.open(VAULT)
                    self.assertEqual(self.count(task), 3)
                    before = self.cached_paths(eligible=False)
                    self.assertEqual(self.cached_paths(), paths)
                    if reset == 'rebuild':
                        with self.assertRaises(TaskError):
                            self.verb('rebuildIndex', nonce='refused')
                        with self.recording_reads([]):
                            self.assertEqual(self.count(task), 3)
                        nonce = self.verb('askRebuild')['nonce']
                    if reset == 'revoke-unselected':
                        active.open(OTHER_VAULT)
                    edited.write_bytes(edited.read_bytes() + b'\n')
                    unseen.rename(parked)
                    scan = (lambda: self.verb('coverage')) if reset == 'revoke-unselected' else (lambda: self.count(task))
                    with self.held_batch(scan) as (old, release):
                        if reset.startswith('revoke'):
                            self.place_epoch += 1
                            task_runner.revoke(self.manager, VAULT, self.place_epoch)
                        elif reset == 'rebuild':
                            self.verb('rebuildIndex', nonce=nonce)
                        else:
                            self.enterContext(patch.object(review_cache, 'CACHE_VERSION', review_cache.CACHE_VERSION + 1))
                            with closing(DiskReviewFacts.open(self.index_root)):
                                pass
                        self.assertEqual(self.cached_paths(), [])
                        release.set()
                        if reset == 'version':
                            self.assertEqual(old.result(timeout=10), 2)
                        else:
                            with self.assertRaisesRegex(TaskError, 'folders changed'):
                                old.result(timeout=10)
                    self.assertEqual(self.cached_paths(), [])
                    self.assertEqual(self.cached_paths(eligible=False), before)
                    parked.rename(unseen)
                    with self.fresh_manager(), self.recording_reads(paths):
                        self.assertEqual(self.count(task), 3)

    def test_revoke_stops_worker_before_waiting_for_catalogue_write(self):
        task = self.library()
        self.assertEqual(self.count(task), 3)
        marker_started = Event()
        worker_was_busy = []
        mark = review_cache.revoke_cache

        def observe_marker(*args, **kwargs):
            worker_was_busy.append(self.manager.busy())
            marker_started.set()
            return mark(*args, **kwargs)

        self.manager.is_busy = True
        self.place_epoch = 1
        with (patch.object(self.manager, 'job', return_value={'task_vault_id': VAULT}),
              patch('rag_worker.vault_index.revoke_cache', side_effect=observe_marker),
              ThreadPoolExecutor(max_workers=1) as pool,
              closing(sqlite3.connect(self.index_root / CATALOGUE)) as writer):
            writer.execute('BEGIN IMMEDIATE')
            revoke = pool.submit(task_runner.revoke, self.manager, VAULT, self.place_epoch)
            self.assertTrue(marker_started.wait(5))
            with self.assertRaises(TimeoutError):
                revoke.result(timeout=.1)
            writer.rollback()
            revoke.result(timeout=5)
        self.assertEqual(worker_was_busy, [False])
        self.assertEqual(self.cached_paths(), [])

    def test_failed_marker_fences_and_uses_canonical_facts_until_retry(self):
        task = self.library()
        paths = [record_path(n) for n in range(3)]
        self.assertEqual(self.count(task), 3)
        before = self.cached_paths(eligible=False)
        old_place = self.place()
        self.place_epoch = 1
        self.manager.is_busy = True
        with (patch.object(self.manager, 'job', return_value={'task_vault_id': VAULT}),
              closing(sqlite3.connect(self.index_root / CATALOGUE)) as writer):
            writer.execute('BEGIN IMMEDIATE')
            task_runner.revoke(self.manager, VAULT, self.place_epoch)
            self.assertFalse(self.manager.busy())
            with self.assertRaisesRegex(TaskError, 'folders changed'):
                task_runner.handle(self.manager, old_place, 'reviewCount', {'taskId': task})
            with self.recording_reads(paths):
                self.assertEqual(self.count(task), 3)
            self.assertEqual(self.cached_paths(eligible=False), before)
        with (self.fresh_manager(),
              patch('rag_worker.vault_index.revoke_cache', side_effect=sqlite3.OperationalError('database or disk is full')),
              self.recording_reads(paths)):
            self.assertEqual(self.count(task), 3)
        self.assertEqual(self.cached_paths(eligible=False), before)
        with self.fresh_manager(), self.recording_reads(paths):
            self.assertEqual(self.count(task), 3)
        with self.fresh_manager(), self.recording_reads([]):
            self.assertEqual(self.count(task), 3)
        self.assertNotEqual(self.cached_paths(eligible=False), before)

    def test_derivation_version_invalidates_all_warm_facts(self):
        task = self.library()
        paths = [record_path(n) for n in range(3)]
        self.assertEqual(self.count(task), 3)
        with self.recording_reads([]):
            self.assertEqual(self.count(task), 3)
        before = self.cached_paths(eligible=False)
        with patch.object(vault_record, 'REVIEW_FACTS_VERSION', 'changed-derivation', create=True):
            self.assertEqual(self.cached_paths(), [])
            with self.recording_reads(paths):
                self.assertEqual(self.count(task), 3)
            self.assertNotEqual(self.cached_paths(eligible=False), before)
            with self.fresh_manager(), self.recording_reads([]):
                self.assertEqual(self.count(task), 3)

    def test_derivation_version_tracks_record_code(self):
        record = vault_record.Record
        inputs = (record.review_facts, record.proposals.fget, record.pending_proposals,
                  record._task_of, vault_record.is_reading_field)
        digest = sha256(''.join(inspect.getsource(function) for function in inputs).encode()).hexdigest()
        self.assertEqual(getattr(vault_record, 'REVIEW_FACTS_VERSION', None), digest,
                         'Review facts derivation changed. Update REVIEW_FACTS_VERSION to invalidate old facts.')

    def test_cancelled_count_keeps_only_committed_batches(self):
        task = self.library(records=60, pending=3)
        cancelled = Event()
        upsert = DiskReviewFacts.upsert

        def cancel_after_commit(cache, rows, publication):
            self.assertTrue(upsert(cache, rows, publication))
            cancelled.set()

        with (patch.object(review_cache, 'BATCH_ROWS', 30),
              patch.object(DiskReviewFacts, 'upsert', cancel_after_commit),
              patch.object(DiskReviewFacts, 'prune') as prune,
              self.recording_reads([record_path(n) for n in range(30)])):
            with self.assertRaisesRegex(TaskError, 'cancelled'):
                task_runner.handle(self.manager, self.place(), 'reviewCount', dict(taskId=task), cancelled=cancelled.is_set)
            prune.assert_not_called()
        self.assertEqual(self.cached_paths(), [record_path(n) for n in range(30)])
        discard_in_place(self.record / record_path(0))
        with self.fresh_manager(), self.recording_reads([record_path(0), *(record_path(n) for n in range(30, 60))]):
            self.assertEqual(self.count(task), 2)

    def test_unreadable_or_unvisited_scope_does_not_prove_absence(self):
        task = self.library()
        paths = [record_path(n) for n in range(3)]
        self.assertEqual(self.count(task), 3)
        (self.record / paths[2]).rename(self.base_path / 'parked')
        error_file = self.record / paths[1]
        error_file.write_bytes(error_file.read_bytes() + b'\n')
        read = vault_record._read_file

        def unreadable(parent, name, *args, **kwargs):
            if name == error_file.name:
                raise PermissionError('injected file read failure')
            return read(parent, name, *args, **kwargs)

        with patch.object(vault_record, '_read_file', unreadable):
            self.assertIsNone(self.count(task))
            self.assertEqual(self.cached_paths(), paths)
            coverage = self.verb('coverage')
            self.assertEqual(coverage['unreadable_records'], 1)
            image = coverage['kinds']['image']
            self.assertEqual((image['recorded'], image['waiting']), (1, 1))

        scandir, inode = os.scandir, (self.record / ONE).stat().st_ino

        def cannot_list(path):
            if isinstance(path, int) and os.fstat(path).st_ino == inode:
                raise PermissionError(13, 'injected directory listing failure')
            return scandir(path)

        with patch.object(os, 'scandir', cannot_list):
            self.assertIsNone(self.count(task))
            self.assertEqual(self.cached_paths(), paths)

        cancelled = Event()
        prune = DiskReviewFacts.prune

        def cancel_before_prune(cache, *args):
            cancelled.set()
            return prune(cache, *args)

        with patch.object(DiskReviewFacts, 'prune', cancel_before_prune):
            with self.assertRaisesRegex(TaskError, 'cancelled'):
                task_runner.handle(self.manager, self.place(), 'reviewCount', dict(taskId=task), cancelled=cancelled.is_set)
        self.assertEqual(self.cached_paths(), paths)
        self.assertEqual(self.count(task), 2)
        self.assertEqual(self.cached_paths(), paths[:2])

        # The sidecar's path must survive a clean walk while its kept-copy root
        # is outside the grant. Central rows have a separate scope.
        kept = f'{TWO}/Z-review-000000.png.md'
        seed_records(self.base_path, self.two, TWO, records=1, pending=1, task=task)
        (self.base_path / kept).rename(self.two / kept.rsplit('/', 1)[-1])
        place = self.place()
        with patch.object(self, 'place', return_value=replace(
            place, folders=(place.folders[0], dict(place.folders[1], placement='beside'))
        )):
            self.assertEqual(self.count(task), 3)
        with patch.object(self, 'place', return_value=replace(place, folders=(place.folders[0],))):
            self.assertEqual(self.count(task), 2)
            self.assertEqual(self.cached_paths(), paths[:2] + [kept])

    def test_corrupt_cache_header_is_preserved_and_rebuilt(self):
        self.check_corrupt_sidecar('header')

    def test_repeated_corruption_through_review_count(self):
        task = self.library()
        paths = [record_path(n) for n in range(3)]
        cache = self.index_root / review_cache.CACHE_FILE
        self.assertEqual(self.count(task), 3)
        authority = [self.record / path for path in paths] + [self.index_root / CATALOGUE]
        before = [path.read_bytes() for path in authority]
        recovery = cache.with_name(review_cache.RECOVERY_DIR) / cache.name
        legacy = cache.with_name(cache.name + '.corrupt-' + 'a' * 32)
        legacy.write_bytes(b'older recovery')
        legacy_wal = legacy.with_name(legacy.name + '-wal')
        legacy_wal.write_bytes(b'older recovery companion')
        unrelated = recovery.with_name(cache.name + '-wal.not-ours')

        for index, header in enumerate((b'bad one!', b'bad two!')):
            with self.subTest(header=header):
                corrupt = header + cache.read_bytes()[len(header):]
                cache.write_bytes(corrupt)
                with self.fresh_manager(), self.recording_reads(paths):
                    self.assertEqual(self.count(task), 3)
                self.assertEqual(recovery.read_bytes(), corrupt)
                self.assertCountEqual(cache.parent.glob(cache.name + '.corrupt-*'),
                                      [legacy, legacy_wal, recovery.parent])
                self.assertEqual(legacy.read_bytes(), b'older recovery')
                self.assertEqual(legacy_wal.read_bytes(), b'older recovery companion')
                if index == 0:
                    unrelated.write_bytes(b'unrelated file inside recovery directory')
                self.assertEqual(unrelated.read_bytes(), b'unrelated file inside recovery directory')
                self.assertEqual([path.read_bytes() for path in authority], before)

    def test_interrupted_quarantine_resumes_without_reusing_old_companions(self):
        task = self.library(records=4, pending=4)
        paths = [record_path(n) for n in range(4)]
        cache = self.index_root / review_cache.CACHE_FILE
        recovery = cache.with_name(review_cache.RECOVERY_DIR) / cache.name
        self.assertEqual(self.count(task), 4)
        quarantine = review_cache._quarantine
        replace_file = os.replace

        interruptions = (('-shm', review_cache.SQLITE_COMPANIONS), ('', ('-wal',)), ('receipt', ('-journal',)))
        for index, (boundary, suffixes) in enumerate(interruptions):
            with self.subTest(boundary=boundary):
                corrupt = b'bad page' + cache.read_bytes()[8:]
                cache.write_bytes(corrupt)
                companions = {suffix: f'{boundary}:{suffix}'.encode() for suffix in suffixes}

                def with_companions(root, *, corrupt=True):
                    # Place the invented companion bytes after SQLite has closed the bad file.
                    if corrupt:
                        self.assertTrue(manager.review_access(VAULT).scan_lock.locked())
                        for suffix, raw in companions.items():
                            cache.with_name(cache.name + suffix).write_bytes(raw)
                    quarantine(root, corrupt=corrupt)

                moves, blocked = [], []

                def refuse_move(source, target, **kwargs):
                    stop_at = review_cache.INCOMING_RECEIPT if boundary == 'receipt' else cache.name + boundary
                    if source == stop_at:
                        blocked.append(source)
                        raise OSError('injected recovery interruption')
                    moves.append(source)
                    return replace_file(source, target, **kwargs)

                with (self.fresh_manager() as manager,
                      patch.object(review_cache, '_quarantine', side_effect=with_companions),
                      patch.object(review_cache.os, 'replace', side_effect=refuse_move),
                      self.recording_reads(paths)):
                    self.assertEqual(self.count(task), 4 - index)
                self.assertIn(cache.name + suffixes[0], moves)
                self.assertEqual(len(blocked), 1)
                self.assertEqual(cache.read_bytes() if cache.exists() else None,
                                 None if boundary == 'receipt' else corrupt)
                discard_in_place(self.record / paths[index])
                with self.fresh_manager(), self.recording_reads(paths):
                    self.assertEqual(self.count(task), 3 - index)
                self.assertEqual(recovery.read_bytes(), corrupt)
                for suffix in review_cache.SQLITE_COMPANIONS:
                    name = cache.name + suffix
                    self.assertFalse(cache.with_name(name).exists())
                    archived = recovery.with_name(name)
                    if suffix in companions:
                        self.assertEqual(archived.read_bytes(), companions[suffix])
                    else:
                        self.assertFalse(archived.exists())
                with self.fresh_manager(), self.recording_reads([]):
                    self.assertEqual(self.count(task), 3 - index)

    def test_quarantine_leaves_foreign_files_and_declines_ambiguous_recovery(self):
        task = self.library(records=1, pending=1)
        path = record_path(0)
        cache = self.index_root / review_cache.CACHE_FILE
        recovery = cache.with_name(review_cache.RECOVERY_DIR) / cache.name
        self.assertEqual(self.count(task), 1)
        corrupt = b'bad page' + cache.read_bytes()[8:]
        cache.write_bytes(corrupt)
        with self.fresh_manager(), self.recording_reads([path]):
            self.assertEqual(self.count(task), 1)
        self.assertEqual(recovery.read_bytes(), corrupt)

        companion = recovery.with_name(cache.name + '-wal')
        sentinel = self.base_path / 'unrelated'
        sentinel.write_bytes(b'foreign target')
        companion.symlink_to(sentinel)
        next_corrupt = b'bad next' + cache.read_bytes()[8:]
        cache.write_bytes(next_corrupt)
        with self.fresh_manager(), self.recording_reads([path]):
            self.assertEqual(self.count(task), 1)
        self.assertEqual(companion.readlink(), sentinel)
        self.assertEqual(sentinel.read_bytes(), b'foreign target')
        self.assertEqual(cache.read_bytes(), next_corrupt)
        self.assertEqual(recovery.read_bytes(), corrupt)
        companion.rename(self.base_path / 'parked-link')

        # Replace a claimed main with a foreign regular file. Merely matching
        # the exact name, size and modification time cannot confer ownership.
        parked = recovery.with_name('unrelated-copy')
        recovery.rename(parked)
        recovery.write_bytes(b'x' * len(corrupt))
        old = parked.stat()
        os.utime(recovery, ns=(old.st_atime_ns, old.st_mtime_ns))
        before = {p.name: (p.stat().st_ino, p.read_bytes()) for p in recovery.parent.iterdir()}
        with self.fresh_manager(), self.recording_reads([path]):
            self.assertEqual(self.count(task), 1)
        self.assertEqual(cache.read_bytes(), next_corrupt)
        self.assertEqual({p.name: (p.stat().st_ino, p.read_bytes()) for p in recovery.parent.iterdir()}, before)

    def test_corrupt_cache_facts_page_is_preserved_and_rebuilt(self):
        self.check_corrupt_sidecar('facts')

    def check_corrupt_sidecar(self, page):
        task = self.library()
        paths = [record_path(n) for n in range(3)]
        cache = self.index_root / review_cache.CACHE_FILE
        self.assertEqual(self.count(task), 3)
        offset = 0
        if page == 'facts':
            with closing(sqlite3.connect(cache)) as db:
                size, = db.execute('PRAGMA page_size').fetchone()
                root_page, = db.execute("SELECT rootpage FROM sqlite_master WHERE name='facts'").fetchone()
            offset = (root_page - 1) * size
        corrupt = bytearray(cache.read_bytes())
        corrupt[offset:offset + 8] = b'bad page'
        cache.write_bytes(corrupt)
        with self.fresh_manager(), self.recording_reads(paths):
            self.assertEqual(self.count(task), 3)
        backup = cache.with_name(review_cache.RECOVERY_DIR) / cache.name
        self.assertEqual(backup.read_bytes(), corrupt)
        with self.fresh_manager(), self.recording_reads(paths if page == 'facts' else []):
            self.assertEqual(self.count(task), 3)
        with self.fresh_manager(), self.recording_reads([]):
            self.assertEqual(self.count(task), 3)
        self.assertEqual(self.cached_paths(), paths)

    def test_complete_count_prunes_rows_of_replaced_record_root(self):
        task = self.library()
        paths = [record_path(n) for n in range(3)]
        self.assertEqual(self.count(task), 3)
        self.assertEqual(self.cached_paths(), paths)
        old_root = self.base_path / 'old-record'
        self.record.rename(old_root)
        (self.record / ONE).mkdir(parents=True)
        updated = self.record / paths[0]
        updated.write_bytes((old_root / paths[0]).read_bytes())
        discard_in_place(updated)
        image = self.verb('coverage')['kinds']['image']
        self.assertEqual((image['recorded'], image['waiting']), (1, 0))
        self.assertEqual(self.cached_paths(), paths[:1])
        self.assertEqual(len(self.cached_paths(eligible=False)), 1)

        # The central root changed again, this time with the old path now read
        # beside the originals. Its old central row is still obsolete.
        self.record.rename(self.base_path / 'replacement-record')
        self.record.mkdir()
        beside = self.one / updated.name
        beside.write_bytes((self.base_path / 'replacement-record' / paths[0]).read_bytes())
        place = self.place()
        with patch.object(self, 'place', return_value=replace(
            place, folders=(dict(place.folders[0], placement='beside'), place.folders[1])
        )):
            image = self.verb('coverage')['kinds']['image']
            self.assertEqual((image['recorded'], image['waiting']), (1, 0))
        self.assertEqual(self.cached_paths(), paths[:1])
        self.assertEqual(len(self.cached_paths(eligible=False)), 1)

    def test_busy_sidecar_leaves_the_count_canonical_and_the_batch_unwritten(self):
        task = self.library()
        self.assertEqual(self.count(task), 3)
        before = self.cached_paths(eligible=False)
        with closing(sqlite3.connect(self.index_root / review_cache.CACHE_FILE)) as reserved:
            reserved.execute('BEGIN IMMEDIATE')
            discard_in_place(self.record / record_path(0))
            with self.fresh_manager(), self.recording_reads([record_path(0)]):
                self.assertEqual(self.count(task), 2)
            self.assertEqual(self.cached_paths(eligible=False), before)
        with self.fresh_manager(), self.recording_reads([record_path(0)]):
            self.assertEqual(self.count(task), 2)
        self.assertNotEqual(self.cached_paths(eligible=False), before)
