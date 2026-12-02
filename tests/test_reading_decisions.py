"""Compare explicit acceptance of generated PAGE XML and a finished Read text run."""
from base64 import b64decode, b64encode
from dataclasses import replace
from hashlib import sha256
from unittest.mock import patch
from xml.sax.saxutils import escape

from PIL import Image

from rag_worker.recognition import READ_TEXT, reading_citation, recognition_result
from rag_worker.storage import database
from rag_worker.task_runner import find_words, handle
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

    def queue_run(self, text, *, path=None, page=None):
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
                model_version='fixture-1', method='engine', instruction_revision='fixture-1',
            )

        with patch.object(self.model, 'call', side_effect=read) as model:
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
        return {hit['path']: (hit['text'], hit['match']['source'], hit['match']['readingRevision'], hit['match']['offsets'])
                for hit in answer['hits']}

    def indexed_readings(self):
        with indexes.using(VAULT), database() as db:
            return {row['path']: (row['text'], reading_citation(row['anchor']))
                    for row in db.execute('SELECT path, text, anchor FROM exact_text WHERE source=?', (SOURCE,))}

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

        self.assertEqual(self.indexed_readings(), {
            self.import_path: (READING, (None, imported['id'], self.fingerprint)),
            self.run_path: (READING, (None, model['id'], self.fingerprint)),
        })
        hits = self.hits('lighthouse')
        self.assertEqual(set(hits), {self.import_path, self.run_path})
        for path, active in ((self.import_path, imported), (self.run_path, model)):
            self.assertEqual(hits[path][:3], (READING, SOURCE, active['id']))
        self.assertEqual(hits[self.import_path][3], hits[self.run_path][3])
        self.assertEqual((self.one / 'page.png').read_bytes(), self.original)
        self.assertEqual((self.two / 'page.png').read_bytes(), self.original)
