"""Synthetic record-read regressions; never open a real vault or call a real model."""
import json
from unittest import mock
from tests import test_task_runner as fixtures
from tests.test_task_runner import ONE, write
from rag_worker import vault_record


class RecordReadTests(fixtures.Base):
    prepared = fixtures.ProcessTriageTests.prepared

    def test_legacy_review_and_decision_share_record_ownership(self):
        task, path, _ = self.prepared()
        store = self.store(); record = store.load(path)
        record.meta['proposals'][0].pop('task')
        store.save(record)
        page = self.verb('reviewItems', taskId=task['id'])
        self.assertEqual(len(page['items']), 1)
        proposal = page['items'][0]['proposals'][0]
        self.verb('decideProposal', taskId=task['id'], path=path, proposalId=proposal['id'], revision=page['items'][0]['revision'], action='accept')
        self.assertEqual(self.store().load(path).pending_proposals(), [])

    def test_large_record_pages_inside_record_without_histories(self):
        task, path, _ = self.prepared()
        store = self.store(); record = store.load(path)
        for n in range(140):
            record.propose('description', '界'*10667, model='synthetic', instruction_version=f"{task['id']}.{n+2}", input_digest=record.meta['fingerprint'], task=task['id'])
        record.add_machine_revision('description', 'h'*600000, model='synthetic', instruction_version='history.1', input_digest=record.meta['fingerprint'])
        record.add_machine_revision('description', 'Current accepted comparison', model='synthetic', instruction_version='history.2', input_digest=record.meta['fingerprint'])
        record.add_machine_revision('unrelated', 'private unrelated field', model='synthetic', instruction_version='other.1', input_digest=record.meta['fingerprint'])
        store.save(record)
        before = store.load(path)._base
        ids = []; offset = 0; pages = 0
        while True:
            page = self.verb('reviewItems', taskId=task['id'], offset=offset)
            self.assertLessEqual(len(json.dumps(page).encode()), 524288)
            for item in page['items']:
                self.assertNotIn('unrelated', item['entries'])
                self.assertTrue(all(set(entry) == {'active'} for entry in item['entries'].values()))
                ids.extend(p['id'] for p in item['proposals'])
            pages += 1
            offset = page['nextOffset']
            if offset is None: break
            self.assertLess(pages, 200)
        self.assertGreater(pages, 1)
        self.assertEqual(len(ids), 141)
        self.assertEqual(len(set(ids)), 141)
        self.assertEqual(store.load(path)._base, before)

    def test_oversized_candidate_is_explicit_and_cannot_be_accepted(self):
        task, path, proposal = self.prepared()
        store = self.store(); record = store.load(path)
        record.meta['proposals'][0]['text'] = 'x'*600000
        store.save(record)
        revision = store.load(path)._base
        page = self.verb('reviewItems', taskId=task['id'])
        self.assertEqual(len(page['items']), 0)
        self.assertEqual(page['blocked'][0]['proposalId'], proposal['id'])
        self.assertIn('too large', page['blocked'][0]['reason'])
        with self.assertRaises(Exception):
            self.verb('decideProposal', taskId=task['id'], path=path, proposalId=proposal['id'], revision=revision, action='accept')
        self.verb('decideProposal', taskId=task['id'], path=path, proposalId=proposal['id'], revision=revision, action='reject')
        self.assertEqual(store.load(path).pending_proposals(), [])

    def test_second_load_corrupt_or_disappeared_is_counted(self):
        task, path, _ = self.prepared()
        for outcome in [None, vault_record.CorruptRecord('synthetic concurrent edit')]:
            with mock.patch.object(vault_record.RecordStore, 'load', side_effect=outcome if isinstance(outcome, Exception) else None, return_value=None):
                page = self.verb('reviewItems', taskId=task['id'])
            self.assertEqual(len(page['items']), 0)
            self.assertEqual(page['unreadable'], 1)

    def test_cursor_refuses_changed_record(self):
        task, path, _ = self.prepared()
        store = self.store(); record = store.load(path)
        for n in range(24):
            record.propose('description', 'synthetic', model='synthetic', instruction_version=f"{task['id']}.{n+2}", input_digest=record.meta['fingerprint'], task=task['id'])
        store.save(record)
        cursor = self.verb('reviewItems', taskId=task['id'])['nextOffset']
        self.assertIsInstance(cursor, dict)
        record = store.load(path); record.set_notes('Changed after page one'); store.save(record)
        with self.assertRaisesRegex(Exception, 'Refresh'):
            self.verb('reviewItems', taskId=task['id'], offset=cursor)

    def test_archive_tags_categories_and_scan_have_practical_bounds(self):
        task, path, _ = self.prepared()
        store = self.store(); record = store.load(path)
        record.set_tags([f'{n:04}-'+'界'*length for n in range(500) for length in (190, 250)])
        store.save(record)
        page = self.verb('archiveItems')
        self.assertLessEqual(len(json.dumps(page).encode()), 524288)
        self.assertLessEqual(len(page['categories']), 128)
        self.assertLessEqual(len(page['items'][0]['tags']), 64)
        self.assertTrue(page['categoriesLimited'])
        self.assertTrue(page['items'][0]['tagsLimited'])
        self.assertTrue(all(len(tag) <= 200 for tag in page['items'][0]['tags']))

    def test_sparse_archive_and_review_advance_after_scan_budget(self):
        task, path, _ = self.prepared()
        other = self.verb('create', spec=fixtures.spec(name='Unrelated'))
        row = next(self.store().rebuild())
        with mock.patch.object(vault_record.RecordStore, 'rebuild', side_effect=lambda: iter([row]*200)):
            archive = self.verb('archiveItems', tag='not present')
            review = self.verb('reviewItems', taskId=other['id'])
        self.assertEqual(archive['nextOffset'], 128)
        self.assertEqual(review['nextOffset'], 128)
        self.assertEqual(len(archive['items']), 0)
        self.assertEqual(len(review['items']), 0)
