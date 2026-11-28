import os
from unittest.mock import patch

from rag_worker.vault_record import RecordStore

from tests.fixtures.review_count import seed_records
from tests.test_task_runner import Base, ONE, spec


class ReviewCountTests(Base):
    def test_total_includes_records_beyond_the_page_walk(self):
        task = self.verb('create', spec=spec(output={'kind': 'read_text'}))
        seed_records(self.record, self.one, ONE, records=260, pending=22, task=task['id'])

        page = self.verb('reviewItems', taskId=task['id'])
        self.assertEqual(len(page['items']), 20)
        self.assertIsNotNone(page['nextOffset'])
        self.assertEqual(self.verb('reviewCount', taskId=task['id']), {'waitingTotal': 22})

    def test_only_the_changed_record_is_read_again(self):
        task = self.verb('create', spec=spec(output={'kind': 'read_text'}))
        seed_records(self.record, self.one, ONE, records=3, pending=3, task=task['id'])
        changed = self.record / ONE / 'Z-review-000001.png.md'
        original_parse = RecordStore._parse_item
        parsed = []

        def parse(store, parts, raw):
            parsed.append(parts[-1])
            return original_parse(store, parts, raw)

        with patch.object(RecordStore, '_parse_item', parse):
            self.assertEqual(self.verb('reviewCount', taskId=task['id']), {'waitingTotal': 3})
            self.assertEqual(len(parsed), 3)
            parsed.clear()

            before = changed.stat()
            data = changed.read_bytes()
            replacement = data.replace(b'state: pending', b'state: rejected').replace(b'A synthetic', b'A snthetic')
            self.assertNotEqual(data, replacement)
            self.assertEqual(len(data), len(replacement))
            changed.write_bytes(replacement)
            os.utime(changed, ns=(before.st_atime_ns, before.st_mtime_ns))

            self.assertEqual(self.verb('coverage')['kinds']['image']['waitingBy'], {task['id']: 2})
            self.assertEqual(self.verb('reviewCount', taskId=task['id']), {'waitingTotal': 2})
            self.assertEqual(parsed, [changed.name])
