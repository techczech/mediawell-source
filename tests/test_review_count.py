import os
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from threading import Event
from unittest.mock import patch

from PIL import Image

from rag_worker.recognition import READ_TEXT, recognition_result
from rag_worker.vault_record import RecordStore, _review_stamp

from tests.fixtures.review_count import seed_records
from tests.test_task_runner import Base, ONE, spec


def discard_in_place(path):
    before = path.stat()
    data = path.read_bytes()
    # Keep the exact byte length and put back mtime, as an external editor can.
    replacement = data.replace(b'state: pending', b'state: rejected').replace(b'A synthetic', b'A snthetic')
    assert data != replacement and len(data) == len(replacement)
    path.write_bytes(replacement)
    os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))


class ReviewCountTests(Base):
    def test_total_includes_records_beyond_the_page_walk(self):
        task = self.verb('create', spec=spec(output={'kind': 'read_text'}))
        seed_records(self.record, self.one, ONE, records=260, pending=22, task=task['id'])

        page = self.verb('reviewItems', taskId=task['id'])
        self.assertEqual(len(page['items']), 20)
        self.assertIsNotNone(page['nextOffset'])
        self.assertEqual(self.verb('reviewCount', taskId=task['id']), {'waitingTotal': 22})

    def test_ledger_permission_error_leaves_each_review_page_usable(self):
        task_id = self.verb('create', spec=spec(output={'kind': 'read_text'}))['id']
        seed_records(self.record, self.one, ONE, records=22, pending=22, task=task_id)
        first = self.verb('reviewItems', taskId=task_id)
        second = self.verb('reviewItems', taskId=task_id, offset=first['nextOffset'])
        self.assertEqual([len(page['items']) for page in (first, second)], [20, 2])
        path, = (self.base_path / 'indexes').rglob('session-search.sqlite3')
        original_stat = Path.stat

        def unreadable(candidate, *args, **kwargs):
            if candidate == path:
                raise PermissionError('Synthetic receipt ledger permission failure')
            return original_stat(candidate, *args, **kwargs)

        with patch.object(Path, 'stat', unreadable):
            self.assertEqual(self.verb('reviewItems', taskId=task_id), first)
            self.assertEqual(self.verb('reviewItems', taskId=task_id, offset=first['nextOffset']), second)
            self.assertEqual(self.verb('reviewCount', taskId=task_id), {'waitingTotal': None})
        self.assertEqual(self.verb('reviewCount', taskId=task_id), {'waitingTotal': 22})

    def test_ledger_permission_error_at_revalidation_withholds_total(self):
        task_id = self.verb('create', spec=spec(output={'kind': 'read_text'}))['id']
        seed_records(self.record, self.one, ONE, records=1, pending=1, task=task_id)
        page = self.verb('reviewItems', taskId=task_id)
        self.assertEqual(page['waitingTotal'], 1)
        path, = (self.base_path / 'indexes').rglob('session-search.sqlite3')
        original_stat = Path.stat

        for verb, expected in [('reviewItems', page | {'waitingTotal': None}), ('reviewCount', {'waitingTotal': None})]:
            with self.subTest(verb=verb):
                reads = 0

                def becomes_unreadable(candidate, *args, **kwargs):
                    nonlocal reads
                    if candidate == path:
                        reads += 1
                        if reads > 1:
                            raise PermissionError('Synthetic receipt ledger permission failure')
                    return original_stat(candidate, *args, **kwargs)

                with patch.object(Path, 'stat', becomes_unreadable):
                    self.assertEqual(self.verb(verb, taskId=task_id), expected)
                self.assertGreater(reads, 1)
        self.assertEqual(self.verb('reviewItems', taskId=task_id), page)
        self.assertEqual(self.verb('reviewCount', taskId=task_id), {'waitingTotal': 1})

    def test_only_the_changed_record_is_read_again(self):
        task = self.verb('create', spec=spec(output={'kind': 'read_text'}))
        seed_records(self.record, self.one, ONE, records=3, pending=3, task=task['id'])
        changed = self.record / ONE / 'Z-review-000001.png.md'
        original_parse = RecordStore._parse_item
        parsed = []

        def parse(store, parts, raw):
            parsed.append(parts[-1])
            return original_parse(store, parts, raw)

        # Both scans happen well after the ctime tick in which these records were written.
        with patch('rag_worker.review_counts.time_ns', return_value=time.time_ns() + 10_000_000_000), \
                patch.object(RecordStore, '_parse_item', parse):
            self.assertEqual(self.verb('reviewCount', taskId=task['id']), {'waitingTotal': 3})
            self.assertEqual(len(parsed), 3)
            parsed.clear()

            discard_in_place(changed)

            self.assertEqual(self.verb('coverage')['kinds']['image']['waitingBy'], {task['id']: 2})
            self.assertEqual(self.verb('reviewCount', taskId=task['id']), {'waitingTotal': 2})
            self.assertEqual(parsed, [changed.name])

    def test_recent_coarse_stamp_cannot_hide_a_same_size_edit(self):
        task = self.verb('create', spec=spec(output={'kind': 'read_text'}))
        seed_records(self.record, self.one, ONE, records=3, pending=3, task=task['id'])
        changed = self.record / ONE / 'Z-review-000001.png.md'
        before = changed.stat()
        tick = 2_000_000_000
        bucket = before.st_ctime_ns // tick * tick

        def coarse_stamp(stat):
            size, ctime, inode, device = _review_stamp(stat)
            # Hold this file in the same two-second ctime tick for both real reads and the edit.
            return size, bucket if inode == before.st_ino else ctime, inode, device

        with patch('rag_worker.review_counts.time_ns', return_value=bucket + tick - 1), \
                patch('rag_worker.vault_record._review_stamp', coarse_stamp):
            self.assertEqual(self.verb('reviewCount', taskId=task['id']), {'waitingTotal': 3})
            discard_in_place(changed)
            self.assertEqual(coarse_stamp(changed.stat()), coarse_stamp(before))
            self.assertEqual(changed.stat().st_mtime_ns, before.st_mtime_ns)

        # The old tick is now eligible for caching. Its first observation must still reread the file.
        with patch('rag_worker.review_counts.time_ns', return_value=bucket + tick + 1), \
                patch('rag_worker.vault_record._review_stamp', coarse_stamp):
            self.assertEqual(self.verb('reviewCount', taskId=task['id']), {'waitingTotal': 2})

    def test_totals_follow_review_decisions_and_a_running_write(self):
        photo = self.one / 'A-new.png'
        Image.new('RGB', (32, 32), 'white').save(photo)
        path = f'{ONE}/{photo.name}'
        task = self.verb('create', spec=spec(scope={'type': 'item', 'path': path}, output={'kind': READ_TEXT}))
        task_id = task['id']
        seed_records(self.record, self.one, ONE, records=60, pending=3, task=task_id)

        def check_against_recount(waiting, accepted):
            store = self.store()
            records, problems = store.rebuild_all()
            self.assertFalse(problems)
            pending = sum(p.get('task') == task_id for row in records
                          for p in store.load(row.path).pending_proposals())
            kept = sum(dict(row.accepted_by).get(task_id, 0) for row in records)
            self.assertEqual((pending, kept), (waiting, accepted))
            counts = self.verb('coverage')['kinds']['image']
            self.assertEqual((counts['waitingBy'].get(task_id, 0), counts['acceptedBy'].get(task_id, 0)),
                             (pending, kept))
            self.assertEqual(counts['fields'], {READ_TEXT: accepted} if accepted else {})
            self.assertEqual(self.verb('reviewCount', taskId=task_id), {'waitingTotal': pending})
            self.assertEqual(self.verb('reviewItems', taskId=task_id)['waitingTotal'], pending)

        check_against_recount(3, 0)
        first = self.verb('reviewItems', taskId=task_id)['items'][0]
        self.assertTrue(self.accept_in_review(task_id, first['path'])['saved'])
        check_against_recount(2, 1)
        second = self.verb('reviewItems', taskId=task_id)['items'][0]
        self.assertTrue(self.verb('decideProposal', taskId=task_id, path=second['path'],
                                  proposalId=second['proposals'][0]['id'], action='reject', revision=second['revision'])['saved'])
        check_against_recount(1, 1)

        writing, release = Event(), Event()
        save = RecordStore.save

        def hold_write(store, record, *args, **kwargs):
            if record.meta.get('path') == path:
                writing.set()
                if not release.wait(10):
                    raise RuntimeError('The count did not release the fixture writer.')
            return save(store, record, *args, **kwargs)

        def read(ref, request):
            return recognition_result(request, 'A new reading', engine='Fixture', model_id=ref.id,
                                      model_name='Fixture', instruction_revision='fixture-1')

        info = replace(self.model.info(None), outputs=frozenset({READ_TEXT}))
        with (patch.object(self.model, 'info', return_value=info),
              patch.object(self.model, 'call', side_effect=read),
              patch.object(RecordStore, 'save', hold_write),
              ThreadPoolExecutor(max_workers=1) as pool):
            self.verb('run', taskId=task_id)
            worker = pool.submit(self.work)
            try:
                self.assertTrue(writing.wait(10), 'worker reached the canonical record save')
                self.assertIsNone(self.verb('reviewCount', taskId=task_id)['waitingTotal'])
                page = self.verb('reviewItems', taskId=task_id)
                self.assertEqual(len(page['items']), 1)
                self.assertIsNone(page['waitingTotal'])
            finally:
                release.set()
            self.assertEqual(worker.result()['done'], 1)
            check_against_recount(2, 1)

            another = self.one / 'A-second.png'
            another.write_bytes(photo.read_bytes())
            self.verb('edit', taskId=task_id, changes={'scope': {'type': 'item', 'path': f'{ONE}/{another.name}'}})
            scan = RecordStore.scan_review

            def run_between_records(store, read_record):
                rows = scan(store, read_record)
                yield next(rows)
                # The folder was already listed when a new record joins it. The run has
                # finished by the time the count checks the ledger again.
                self.verb('run', taskId=task_id)
                self.assertEqual(self.work()['done'], 1)
                yield from rows

            with patch.object(RecordStore, 'scan_review', run_between_records):
                self.assertIsNone(self.verb('reviewCount', taskId=task_id)['waitingTotal'])

        check_against_recount(3, 1)
