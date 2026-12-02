"""Compare explicit acceptance of generated PAGE XML and a finished Read text run."""
from base64 import b64decode, b64encode
from dataclasses import replace
from hashlib import sha256
import sys
from unittest import skipUnless
from unittest.mock import patch
from xml.sax.saxutils import escape

from PIL import Image

from rag_worker.recognition import READ_TEXT, reading_citation, reading_field, recognition_result
from rag_worker.storage import database
from rag_worker.task_runner import find_words, handle
from rag_worker.task_store import TaskError
from rag_worker.vault_index import indexes
from tests.test_page_xml_import import document
from tests.test_task_runner import Base, ONE, TWO, VAULT, spec

READING = 'Amber lighthouse café'
SOURCE = 'record:read_text'


class ReadingDecisionTests(Base):
    def setUp(self):
        super().setUp()
        self.import_path, self.run_path = (f'{member}/page.png' for member in (ONE, TWO))
        first, second = self.one / 'page.png', self.two / 'page.png'
        Image.new('RGB', (160, 100), 'ivory').save(first)
        self.original = first.read_bytes()
        second.write_bytes(self.original)
        self.fingerprint = sha256(self.original).hexdigest()
        info = replace(self.model.info(None), outputs=frozenset({READ_TEXT}))
        supported = patch.object(self.model, 'info', return_value=info)
        supported.start()
        self.addCleanup(supported.stop)

    def item(self, path, **args):
        place = replace(self.place(), members=(ONE, TWO))
        return handle(self.manager, place, 'itemRecord', dict(path=path, **args))

    def queue_xml(self, text):
        xml = document(contents=f'<p:TextRegion id="reading"><p:TextEquiv><p:Unicode>{escape(text)}</p:Unicode>'
                                '</p:TextEquiv></p:TextRegion>')
        self.assertEqual(self.verb('importPageXml', path=self.import_path, xml=b64encode(xml).decode()), {'saved': True})
        return xml

    def queue_run(self, text, *, path=None, page=None, version='fixture-1'):
        path = path or self.run_path
        scope = {'type': 'item', 'path': path}
        if page is not None:
            scope['pages'] = [page]
        task = self.verb('create', spec=spec(name='Read fixture', scope=scope, output={'kind': READ_TEXT}))
        expected_original = self.store().identify(path).fingerprint

        def read(ref, request):
            self.assertEqual(request.page.source_revision, expected_original)
            self.assertEqual(request.page.page_number, page)
            return recognition_result(
                request, text, engine='Synthetic engine', model_id=ref.id, model_name='Fixture reader',
                model_version=version, method='engine', instruction_revision='fixture-1',
            )

        info = replace(self.model.info(None), recognition_version=version)
        with patch.object(self.model, 'info', return_value=info), patch.object(self.model, 'call', side_effect=read) as model:
            run_id = self.verb('run', taskId=task['id'])['runId']
            status = self.work(run_id)
        self.assertEqual((status['state'], status['done'], status['failed']), ('finished', 1, 0))
        model.assert_called_once()
        return task['id'], run_id

    def decide_xml(self, action='accept', shown=None):
        if shown is None:
            shown = self.item(self.import_path)
        place = replace(self.place(), members=(ONE, TWO))
        return handle(self.manager, place, 'decidePageXml', {
            'path': self.import_path, 'proposalId': shown['pageXmlProposal']['id'],
            'action': action, 'revision': shown['revision'],
        })

    def review(self, task):
        item, = self.verb('reviewItems', taskId=task)['items']
        return item

    def decide_run(self, task, action='accept', shown=None):
        if shown is None:
            shown = self.review(task)
        return self.verb('decideProposal', taskId=task, path=shown['path'], proposalId=shown['proposals'][0]['id'],
                         action=action, revision=shown['revision'])

    def hits(self, query):
        answer = find_words([self.place()], query)
        self.assertTrue(answer['vaults'][0]['searched'], answer['vaults'])
        hits = answer['hits']
        self.assertEqual(len(hits), len({hit['path'] for hit in hits}), 'one picture reading hit per original')
        return {hit['path']: (hit['text'], hit['match']['source'], hit['match']['readingRevision'], hit['match']['offsets'])
                for hit in hits}

    def indexed_readings(self):
        with indexes.using(VAULT), database() as db:
            rows = db.execute('SELECT path, text, anchor FROM exact_text WHERE source=?', (SOURCE,)).fetchall()
        self.assertEqual(len(rows), len({row['path'] for row in rows}), 'one indexed reading row per fixture item')
        return {row['path']: (row['text'], reading_citation(row['anchor'])) for row in rows}

    def committed(self, path):
        record = self.store().load(path)
        raw = (self.record / (path + '.md')).read_bytes()
        self.assertEqual(record._base, sha256(raw).hexdigest())
        active = record.machine_entry(READ_TEXT)['active']
        self.assertEqual(self.item(path)['accepted'][0]['text'], record.reading_value(active)['text'])
        return raw, active

    def test_picture_import_and_finished_run_publish_equivalent_search_evidence(self):
        xml = self.queue_xml(READING)
        task, run_id = self.queue_run(READING)
        self.assertEqual(self.item(self.import_path)['pageXmlProposal']['text'], READING)
        self.assertEqual(self.review(task)['proposals'][0]['text'], READING)
        for path in (self.import_path, self.run_path):
            self.assertEqual(self.item(path)['accepted'], [])
        self.assertEqual(self.hits('lighthouse'), {})
        self.assertEqual(self.indexed_readings(), {})

        self.assertEqual(self.decide_xml(), {'saved': True, 'indexPending': False})
        self.assertEqual(set(self.hits('lighthouse')), {self.import_path})
        self.assertEqual(self.decide_run(task), {'saved': True, 'indexPending': False})
        xml_raw, imported = self.committed(self.import_path)
        run_raw, model = self.committed(self.run_path)

        self.assertNotEqual(xml_raw, run_raw)
        for active in (imported, model):
            self.assertEqual(active['text'].encode(), READING.encode())
            self.assertEqual(active['input_digest'], self.fingerprint)
            self.assertEqual(active['recognition']['source_revision'], self.fingerprint)
            self.assertNotIn('reading_body', active)   # picture text stays inline for both routes
        self.assertEqual(imported['recognition']['method'], 'page_xml_import')
        self.assertEqual(b64decode(imported['page_xml']['bytes_base64'], validate=True), xml)
        self.assertEqual(imported['page_xml']['sha256'], sha256(xml).hexdigest())
        self.assertEqual(model['recognition']['method'], 'engine')
        self.assertEqual(model['recognition_run'], run_id)
        self.assertNotIn('page_xml', model)

        self.assert_indexed({self.import_path: imported, self.run_path: model}, READING)
        hits = self.hits('lighthouse')
        self.assertEqual(set(hits), {self.import_path, self.run_path})
        for path, active in ((self.import_path, imported), (self.run_path, model)):
            self.assertEqual(hits[path][:3], (READING, SOURCE, active['id']))
        self.assertEqual(hits[self.import_path][3], hits[self.run_path][3])
        self.assertEqual((self.one / 'page.png').read_bytes(), self.original)
        self.assertEqual((self.two / 'page.png').read_bytes(), self.original)

    def test_both_decisions_refuse_a_displaced_revision_and_a_changed_original(self):
        self.queue_xml(READING)
        first_task, _ = self.queue_run(READING)
        self.decide_xml()
        self.decide_run(first_task)
        accepted_hits = self.hits('lighthouse')
        accepted = {path: self.committed(path)[1] for path in (self.import_path, self.run_path)}

        self.queue_xml('Candidate sailboat')
        next_task, _ = self.queue_run('Candidate sailboat', version='fixture-2')
        for path, photo, review, decide, previous, changed in (
            (self.import_path, self.one / 'page.png', lambda: self.item(self.import_path),
             lambda shown: self.decide_xml(shown=shown), 'imported reading changed', 'picture changed'),
            (self.run_path, self.two / 'page.png', lambda: self.review(next_task),
             lambda shown: self.decide_run(next_task, shown=shown), 'record changed', 'original changed'),
        ):
            with self.subTest(path=path):
                opened = review()
                store = self.store()
                record = store.load(path)
                record.set_notes('Fixture note saved while Review was open')
                store.save(record)
                raw_before = (self.record / (path + '.md')).read_bytes()
                with self.assertRaisesRegex(TaskError, previous):
                    decide(opened)
                self.assertEqual(self.committed(path), (raw_before, accepted[path]))

                Image.new('RGB', (160, 100), 'black').save(photo)
                try:
                    with self.assertRaisesRegex(TaskError, changed):
                        decide(review())
                    self.assertEqual(self.committed(path), (raw_before, accepted[path]))
                    # Search withholds the old citation while its original has different bytes.
                    self.assertNotIn(path, self.hits('lighthouse'))
                finally:
                    photo.write_bytes(self.original)
                self.assertEqual(self.hits('lighthouse'), accepted_hits)
                self.assertEqual(self.hits('sailboat'), {})

    @skipUnless(sys.platform == 'darwin', 'PDF reading bodies use the macOS PDFKit fixture')
    def test_run_decision_refuses_a_corrupt_pending_body_and_preserves_previous_reading(self):
        photo = self.one / 'scan.pdf'
        Image.new('RGB', (80, 100), 'white').save(photo)
        path = f'{ONE}/{photo.name}'
        first_task, _ = self.queue_run('Cobalt orchid', path=path, page=1)
        self.decide_run(first_task)
        accepted_hits = self.hits('orchid')
        next_task, _ = self.queue_run('Violet nasturtium', path=path, page=1, version='fixture-2')
        shown = self.review(next_task)
        record = self.store().load(path)
        record_file = self.record / (path + '.md')
        raw = record_file.read_bytes()
        active = record.machine_entry(reading_field(1))['active']
        pending, = record.pending_proposals()
        shelf = self.record / '_multiwell' / 'readings' / record.meta['reading_store_id'] / 'bodies'
        last_accepted = shelf / (active['reading_body'] + '.json')
        accepted_bytes = last_accepted.read_bytes()
        damaged = shelf / (pending['reading_body'] + '.json')
        self.assertNotEqual(damaged, last_accepted)
        invalid_bytes = b'{"text": "Unverified buttercup"}'
        damaged.write_bytes(invalid_bytes)

        with self.assertRaisesRegex(TaskError, 'reading is unavailable'):
            self.decide_run(next_task, shown=shown)
        self.assertEqual(record_file.read_bytes(), raw)
        self.assertEqual(last_accepted.read_bytes(), accepted_bytes)
        self.assertEqual(damaged.read_bytes(), invalid_bytes)
        self.assertEqual(self.item(path, page=1)['accepted'][0]['text'], 'Cobalt orchid')
        self.assertEqual(self.hits('orchid'), accepted_hits)
        self.assertEqual(self.hits('nasturtium'), {})
        self.assertEqual(self.hits('buttercup'), {})

    def test_page_xml_currently_accepts_tampered_evidence_after_import(self):
        # Characterise the difference from a digest-checked run body. PAGE XML checks its
        # original and proposal IDs at decision time, but copies the stored XML evidence.
        self.queue_xml(READING)
        self.decide_xml()
        _, previous = self.committed(self.import_path)
        self.queue_xml('Lemon sailboat')
        store = self.store()
        record = store.load(self.import_path)
        candidate, = record.pending_proposals()
        candidate['page_xml']['bytes_base64'] = b64encode(b'broken PAGE evidence').decode()
        old_digest = candidate['page_xml']['sha256']
        store.save(record)

        self.assertEqual(self.decide_xml(), {'saved': True, 'indexPending': False})
        _, accepted = self.committed(self.import_path)
        evidence = b64decode(accepted['page_xml']['bytes_base64'], validate=True)
        self.assertEqual(evidence, b'broken PAGE evidence')
        self.assertEqual(accepted['page_xml']['sha256'], old_digest)
        self.assertNotEqual(sha256(evidence).hexdigest(), old_digest)
        earlier, = self.store().load(self.import_path).earlier_readings(READ_TEXT)
        self.assertEqual(earlier, previous)
        self.assertEqual(set(self.hits('sailboat')), {self.import_path})

    def assert_indexed(self, active, text):
        expected = {path: (text, (None, revision['id'], self.fingerprint)) for path, revision in active.items()}
        self.assertEqual(self.indexed_readings(), expected, 'decisions did not replace the exact-words rows')

    def test_supersession_discard_and_reopen_keep_one_current_reading_on_each_route(self):
        self.queue_xml(READING)
        task, _ = self.queue_run(READING)
        self.decide_xml()
        self.decide_run(task)
        old_hits = self.hits('lighthouse')
        paths = (self.import_path, self.run_path)
        first = {path: self.committed(path)[1] for path in paths}
        self.assertEqual(set(old_hits), set(paths))

        second = 'Silver sailboat'
        self.queue_xml(second)
        task, _ = self.queue_run(second, version='fixture-2')
        self.assertEqual(self.hits('lighthouse'), old_hits)
        self.assertEqual(self.hits('sailboat'), {})
        self.assertEqual(self.decide_xml(), {'saved': True, 'indexPending': False})
        self.assertEqual(self.decide_run(task), {'saved': True, 'indexPending': False})
        current = {path: self.committed(path)[1] for path in paths}
        # Read the index before Find can bring the saved record and its index back into agreement.
        self.assert_indexed(current, second)
        self.assertEqual(self.hits('lighthouse'), {})
        new_hits = self.hits('sailboat')
        self.assertEqual(set(new_hits), set(paths))

        self.queue_xml('Discarded dandelion')
        waiting, _ = self.queue_run('Discarded dandelion', version='fixture-3')
        self.assertEqual(self.hits('dandelion'), {})
        self.assertEqual(self.decide_xml(action='discard'), {'saved': True})
        self.assertEqual(self.decide_run(waiting, action='reject'), {'saved': True})
        self.assert_indexed(current, second)

        indexes.close(VAULT)
        indexes.open(VAULT)
        self.assertEqual(self.hits('sailboat'), new_hits)
        self.assertEqual(self.hits('dandelion'), {})
        self.assertEqual(self.hits('lighthouse'), {})
        for path in paths:
            with self.subTest(path=path):
                view = self.item(path)
                self.assertEqual(view['pending'], 0)
                active, = view['accepted']
                self.assertEqual(active['text'], second)
                self.assertEqual(active['recognition']['record_entry'], current[path]['id'])
                self.assertEqual(current[path]['replaces'], first[path]['id'])
                self.assertEqual(new_hits[path][:3], (second, SOURCE, current[path]['id']))
                self.assertEqual(self.committed(path)[1], current[path])
                earlier, = self.store().load(path).earlier_readings(READ_TEXT)
                self.assertEqual(earlier, first[path])
                self.assertEqual([old['text'] for old in active['earlier']], [READING])

    def test_immediate_index_assertion_detects_a_skipped_decision_refresh(self):
        self.queue_xml(READING)
        task, _ = self.queue_run(READING)
        self.decide_xml()
        self.decide_run(task)
        self.assertEqual(set(self.hits('lighthouse')), {self.import_path, self.run_path})
        before = self.indexed_readings()

        second = 'Silver sailboat'
        self.queue_xml(second)
        task, _ = self.queue_run(second, version='fixture-2')
        with patch.object(indexes, 'refresh_record_item', return_value=True) as skipped:
            self.decide_xml()
            self.decide_run(task)
        self.assertEqual(skipped.call_count, 2)
        self.assertEqual(self.indexed_readings(), before)
        paths = (self.import_path, self.run_path)
        current = {path: self.committed(path)[1] for path in paths}
        self.assertTrue(all(entry['text'] == second for entry in current.values()))
        with self.assertRaisesRegex(AssertionError, 'decisions did not replace the exact-words rows'):
            self.assert_indexed(current, second)

        # Find's normal reconciliation repairs the skipped refresh later.
        self.assertEqual(set(self.hits('sailboat')), set(paths))
        self.assert_indexed(current, second)
