"""Import through the vault's task interface, then review and search the real record."""
from base64 import b64decode, b64encode
from dataclasses import replace
from hashlib import sha256
import json

from PIL import Image

from rag_worker.page_xml import MAX_XML_BYTES
from rag_worker.task_runner import find_words, handle
from rag_worker.task_store import TaskError
from tests.test_task_runner import Base, ONE, TWO

NS = 'http://schema.primaresearch.org/PAGE/gts/pagecontent/'
LAYOUT = '''
<p:ReadingOrder><p:OrderedGroup id="o">
  <p:RegionRefIndexed index="1" regionRef="second"/>
  <p:RegionRefIndexed index="0" regionRef="first"/>
</p:OrderedGroup></p:ReadingOrder>
<p:TextRegion id="second"><p:TextEquiv><p:Unicode>Region fallback</p:Unicode></p:TextEquiv></p:TextRegion>
<p:TextRegion id="first">
  <p:TextLine id="two" custom="readingOrder {index:1;}">
    <p:Coords points="0,20 160,20 40,30"/><p:Baseline points="0,25 40,25"/>
    <p:TextEquiv index="invalid"><p:Unicode>Wrong</p:Unicode></p:TextEquiv>
    <p:TextEquiv index="2"><p:Unicode>Alternative</p:Unicode></p:TextEquiv>
    <p:TextEquiv index="0" conf="0.82"><p:Unicode>  Cafe&#x301; &amp; &lt;b&gt;\n  </p:Unicode></p:TextEquiv>
  </p:TextLine>
  <p:TextLine id="one" custom="readingOrder {index:0;}">
    <p:Coords points="1,1 40,1 40,12 1,12"/>
    <p:TextEquiv conf="NaN"><p:Unicode>Amber lighthouse</p:Unicode></p:TextEquiv>
  </p:TextLine>
</p:TextRegion>'''
READING = 'Amber lighthouse\n  Cafe\u0301 & <b>\n  \nRegion fallback'


def document(contents=LAYOUT, name='page.png', width=160, namespace='2019-07-15', attributes='conf="0.7"',
             metadata='<p:Creator>Fixture producer</p:Creator>'):
    return f'''<?xml version="1.0" encoding="UTF-8"?>
<p:PcGts xmlns:p="{NS}{namespace}"><p:Metadata>{metadata}</p:Metadata>
<p:Page imageFilename="{name}" imageWidth="{width}" imageHeight="100" {attributes}>{contents}</p:Page>
</p:PcGts>'''.encode()


class PageXmlImportTests(Base):
    def setUp(self):
        super().setUp()
        self.photo = self.one / 'page.png'
        Image.new('RGB', (160, 100), 'white').save(self.photo)
        self.original = self.photo.read_bytes()
        self.path = f'{ONE}/page.png'

    def import_xml(self, data):
        return self.verb('importPageXml', path=self.path, xml=b64encode(data).decode('ascii'))

    def view(self):
        return handle(self.manager, replace(self.place(), members=(ONE, TWO)), 'itemRecord', {'path': self.path})

    def decide(self, action, view=None):
        view = view or self.view()
        place = replace(self.place(), members=(ONE, TWO))
        return handle(self.manager, place, 'decidePageXml', dict(path=self.path, proposalId=view['pageXmlProposal']['id'],
                                                               action=action, revision=view['revision']))

    def test_import_review_discard_accept_search_and_evidence(self):
        store = self.store()
        identity = store.identify(self.path)
        record = store.create(identity)
        record.add_machine_revision('description', 'White page', model='Fixture', instruction_version='description.1',
                                    input_digest=identity.fingerprint)
        record.add_machine_revision('read_text', 'Prior reading', model='Fixture', instruction_version='reader.1',
                                    input_digest=identity.fingerprint)
        store.save(record)
        before = self.view()['accepted']

        raw = document()
        self.assertEqual(self.import_xml(raw), {'saved': True})
        view = self.view()
        self.assertEqual(view['accepted'], before)
        self.assertEqual(find_words([self.place()], 'lighthouse')['hits'], [])
        proposal = view['pageXmlProposal']
        self.assertEqual(proposal['text'], READING)
        self.assertEqual(proposal['recognition']['engine'], 'Fixture producer')
        self.assertIsNone(proposal['recognition']['engine_version'])
        self.assertIsNone(proposal['recognition']['model_version'])
        self.assertEqual(proposal['details']['confidence'], {'value': 0.7, 'scale': '0–1', 'scope': 'page'})
        lines = proposal['details']['layout']['lines']
        self.assertEqual([line['id'] for line in lines], ['one', 'two'])
        self.assertIsNone(lines[0]['confidence'])
        self.assertEqual(lines[1]['confidence']['value'], 0.82)
        self.assertIsNone(lines[1]['polygon_px'])
        self.assertEqual(lines[1]['baseline_px'], [[0, 25], [40, 25]])
        self.assertIn('coordinates were omitted', proposal['details']['warning'])
        self.assertNotIn('bytes_base64', json.dumps(view))

        self.decide('discard', view)
        self.assertEqual(self.view()['accepted'], before)
        self.assertNotIn('pageXmlProposal', self.view())
        self.import_xml(raw)
        with self.assertRaisesRegex(TaskError, 'already has an imported reading waiting for review'):
            self.import_xml(raw)
        self.assertEqual(self.decide('accept'), {'saved': True, 'indexPending': False})
        accepted = self.view()
        reading = next(entry for entry in accepted['accepted'] if entry['field'] == 'read_text')
        self.assertEqual(reading['text'], READING)
        self.assertEqual(reading['recognition']['method'], 'page_xml_import')
        self.assertEqual(reading['pageXml']['layout']['reading_order'], ['one', 'two'])
        record = store.load(self.path)
        entry = record.machine_entry('read_text')
        self.assertEqual([revision['text'] for revision in record.earlier_readings('read_text')], ['Prior reading'])
        # Accepting the import stores when it was accepted; the prior reading, accepted before that was recorded, has none.
        self.assertRegex(entry['active']['accepted_at'], r'^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$')
        self.assertEqual(reading['acceptedAt'], entry['active']['accepted_at'])
        prior, = reading['earlier']
        self.assertEqual((prior['text'], prior['acceptedAt'], prior['replacedAt']), ('Prior reading', None, entry['active']['accepted_at']))
        self.assertEqual(reading['earlierMore'], 0)
        self.assertEqual(b64decode(entry['active']['page_xml']['bytes_base64']), raw)
        self.assertEqual(entry['active']['page_xml']['sha256'], sha256(raw).hexdigest())
        self.assertEqual(self.photo.read_bytes(), self.original)
        hits = find_words([self.place()], 'lighthouse')['hits']
        self.assertEqual([(hit['path'], hit['match']['source']) for hit in hits], [(self.path, 'record:read_text')])

    def test_accept_refuses_page_xml_with_a_mismatched_digest(self):
        self.import_xml(document())
        store = self.store()
        record = store.load(self.path)
        proposal, = record.pending_proposals()
        tampered = document().replace(b'Amber lighthouse', b'Amber windmill')
        proposal['page_xml']['bytes_base64'] = b64encode(tampered).decode('ascii')
        store.save(record)

        with self.assertRaisesRegex(TaskError, 'This imported reading is unavailable'):
            self.decide('accept')

    def test_accept_without_saved_recognition_preserves_record_until_reimport(self):
        raw = document()
        self.import_xml(raw.replace(b'Amber lighthouse', b'Bronze observatory'))
        self.assertEqual(self.decide('accept'), {'saved': True, 'indexPending': False})
        store = self.store()
        previous = store.load(self.path).machine_entry('read_text')['active']
        prior_hits = find_words([self.place()], 'observatory')['hits']
        self.assertEqual([(hit['path'], hit['match']['source']) for hit in prior_hits],
                         [(self.path, 'record:read_text')])

        self.assertEqual(self.import_xml(raw), {'saved': True})
        record = store.load(self.path)
        proposal, = record.pending_proposals()
        self.assertEqual(b64decode(proposal['page_xml']['bytes_base64'], validate=True), raw)
        proposal.pop('recognition')
        store.save(record)
        record_path = self.record / (self.path + '.md')
        before = record_path.read_bytes()
        staged = self.view()
        self.assertEqual(staged['pageXmlProposal']['id'], proposal['id'])

        with self.assertRaises(TaskError) as refused:
            self.decide('accept', staged)
        self.assertEqual(str(refused.exception),
                         'This imported reading is unavailable. Discard it and import the XML again.')
        self.assertEqual(record_path.read_bytes(), before)
        self.assertEqual(store.load(self.path).pending_proposals(), [proposal])
        self.assertEqual(store.load(self.path).machine_entry('read_text')['active'], previous)
        self.assertEqual(find_words([self.place()], 'observatory')['hits'], prior_hits)
        self.assertEqual(find_words([self.place()], 'lighthouse')['hits'], [])

        self.assertEqual(self.decide('discard', staged), {'saved': True})
        self.assertNotIn('pageXmlProposal', self.view())
        self.assertEqual(find_words([self.place()], 'observatory')['hits'], prior_hits)

        self.assertEqual(self.import_xml(raw), {'saved': True})
        fresh = self.view()
        fresh_id = fresh['pageXmlProposal']['id']
        self.assertNotEqual(fresh_id, proposal['id'])
        self.assertEqual(self.decide('accept', fresh), {'saved': True, 'indexPending': False})

        accepted = store.load(self.path)
        self.assertEqual(accepted.pending_proposals(), [])
        active = accepted.machine_entry('read_text')['active']
        self.assertEqual((active['text'], active['from_proposal'], active['replaces']),
                         (READING, fresh_id, previous['id']))
        self.assertEqual(accepted.earlier_readings('read_text'), [previous])
        self.assertEqual(self.photo.read_bytes(), self.original)
        reading, = self.view()['accepted']
        self.assertEqual((reading['field'], reading['text']), ('read_text', READING))
        earlier, = reading['earlier']
        self.assertEqual(earlier['text'], previous['text'])
        self.assertEqual(find_words([self.place()], 'observatory')['hits'], [])
        hit, = find_words([self.place()], 'lighthouse')['hits']
        self.assertEqual((hit['path'], hit['match']['source'], hit['match']['readingRevision']),
                         (self.path, 'record:read_text', active['id']))

    def test_unreadable_saved_recognition_can_still_be_discarded(self):
        cases = {
            'non-object': ['PAGE XML'],
            'empty object': {},
            'method only': {'method': 'page_xml_import'},
            'unreadable engine version': {'engine_version': ['Fixture version']},
        }
        store = self.store()
        record_path = self.record / (self.path + '.md')
        for case, recognition in cases.items():
            with self.subTest(case=case):
                self.assertEqual(self.import_xml(document()), {'saved': True})
                record = store.load(self.path)
                proposal, = record.pending_proposals()
                if case == 'unreadable engine version':
                    recognition = proposal['recognition'] | recognition
                proposal['recognition'] = recognition
                store.save(record)
                before = record_path.read_bytes()
                staged = self.view()
                self.assertEqual(staged['pageXmlProposal']['id'], proposal['id'])

                with self.assertRaisesRegex(TaskError, 'This imported reading is unavailable'):
                    self.decide('accept', staged)
                self.assertEqual(record_path.read_bytes(), before)
                self.assertEqual(self.decide('discard', staged), {'saved': True})
                self.assertNotIn('pageXmlProposal', self.view())

    def test_refused_page_xml_preserves_reading_and_search_until_reimport(self):
        raw = document()
        self.import_xml(raw.replace(b'Amber lighthouse', b'Bronze observatory'))
        self.assertEqual(self.decide('accept'), {'saved': True, 'indexPending': False})
        store = self.store()
        previous = store.load(self.path).machine_entry('read_text')['active']
        prior_hits = find_words([self.place()], 'observatory')['hits']
        self.assertEqual([hit['path'] for hit in prior_hits], [self.path])

        self.import_xml(raw)
        record = store.load(self.path)
        proposal, = record.pending_proposals()
        tampered = raw.replace(b'Amber lighthouse', b'Amber windmill')
        proposal['page_xml']['bytes_base64'] = b64encode(tampered).decode('ascii')
        store.save(record)
        record_path = self.record / (self.path + '.md')
        before = record_path.read_bytes()
        staged = self.view()

        with self.assertRaisesRegex(TaskError, 'Discard it and import the XML again'):
            self.decide('accept', staged)
        self.assertEqual(record_path.read_bytes(), before)
        self.assertEqual(store.load(self.path).pending_proposals(), [proposal])
        self.assertEqual(store.load(self.path).machine_entry('read_text')['active'], previous)
        self.assertEqual(find_words([self.place()], 'observatory')['hits'], prior_hits)
        self.assertEqual(find_words([self.place()], 'lighthouse')['hits'], [])

        self.assertEqual(self.decide('discard', staged), {'saved': True})
        self.assertEqual(find_words([self.place()], 'observatory')['hits'], prior_hits)
        self.assertEqual(self.import_xml(raw), {'saved': True})
        self.assertEqual(self.decide('accept'), {'saved': True, 'indexPending': False})
        accepted = store.load(self.path)
        active = accepted.machine_entry('read_text')['active']
        self.assertEqual(active['text'], READING)
        self.assertEqual(b64decode(active['page_xml']['bytes_base64'], validate=True), raw)
        self.assertEqual(active['page_xml']['sha256'], sha256(raw).hexdigest())
        self.assertEqual(accepted.earlier_readings('read_text'), [previous])
        self.assertEqual(find_words([self.place()], 'observatory')['hits'], [])
        self.assertEqual([hit['path'] for hit in find_words([self.place()], 'lighthouse')['hits']], [self.path])

    def test_malformed_page_xml_evidence_can_still_be_discarded(self):
        raw = document()
        encoded = b64encode(raw).decode('ascii')
        digest = sha256(raw).hexdigest()
        cases = {
            'non-object evidence': [],
            'non-string base64': {'bytes_base64': 123, 'sha256': digest},
            'non-ASCII base64': {'bytes_base64': 'é', 'sha256': digest},
            'invalid base64 with otherwise matching bytes': {'bytes_base64': '!' + encoded, 'sha256': digest},
            'missing digest': {'bytes_base64': encoded},
        }
        store = self.store()
        record_path = self.record / (self.path + '.md')
        for case, evidence in cases.items():
            with self.subTest(case=case):
                self.import_xml(raw)
                record = store.load(self.path)
                proposal, = record.pending_proposals()
                proposal['page_xml'] = evidence
                store.save(record)
                before = record_path.read_bytes()
                staged = self.view()
                self.assertEqual(staged['pageXmlProposal']['id'], proposal['id'])

                with self.assertRaisesRegex(TaskError, 'This imported reading is unavailable'):
                    self.decide('accept', staged)
                self.assertEqual(record_path.read_bytes(), before)
                self.assertEqual(self.decide('discard', staged), {'saved': True})
                self.assertNotIn('pageXmlProposal', self.view())

    def test_seven_large_imports_keep_earlier_readings_and_bound_the_record(self):
        store = self.store()
        record_path = self.record / (self.path + '.md')
        expected = []
        sizes = []
        for number in range(1, 8):
            reading = f'Reading {number}'
            raw = document(contents=f'<p:TextRegion id="region"><p:TextEquiv><p:Unicode>{reading}</p:Unicode>'
                                    '</p:TextEquiv></p:TextRegion>')
            raw = raw.ljust(MAX_XML_BYTES - 1)
            expected.append((reading, sha256(raw).hexdigest()))
            self.assertEqual(self.import_xml(raw), {'saved': True})
            self.assertEqual(self.decide('accept'), {'saved': True, 'indexPending': False})
            sizes.append(record_path.stat().st_size)

        self.assertLess(max(sizes), 2 * 1024 * 1024, sizes)
        record = store.load(self.path)
        active = record.machine_entry('read_text')['active']
        self.assertEqual((active['text'], sha256(b64decode(active['page_xml']['bytes_base64'])).hexdigest()), expected[-1])
        earlier = record.earlier_readings('read_text')
        self.assertCountEqual([(entry['text'], sha256(b64decode(entry['page_xml']['bytes_base64'])).hexdigest())
                               for entry in earlier], expected[:-1])
        print(f'Seven PAGE XML acceptances, item record bytes {sizes}', flush=True)

    def test_mismatched_geometry_keeps_text_and_provenance_without_overlays(self):
        metadata = '''<p:Creator>Fixture</p:Creator><p:MetadataItem type="processingStep" name="recognition/text" value="ocrd-fixture">
<p:Labels externalModel="ocrd-tool" externalId="version"><p:Label type="ocrd-fixture" value="2.1"/></p:Labels>
</p:MetadataItem>'''
        for date, width, attrs, warning in [
            ('2013-07-15', 161, '', 'dimensions differ'),
            ('2024-07-15', 160, 'orientation="90"', 'orientation or pixel mapping'),
        ]:
            with self.subTest(date=date):
                self.import_xml(document(width=width, namespace=date, attributes=attrs, metadata=metadata))
                proposal = self.view()['pageXmlProposal']
                self.assertEqual(proposal['text'], READING)
                self.assertEqual(proposal['recognition']['engine_version'], '2.1')
                self.assertEqual(proposal['details']['namespace'], NS + date)
                layout = proposal['details']['layout']
                self.assertTrue(all(line['polygon_px'] is None and line['baseline_px'] is None for line in layout['lines']))
                self.assertIn(warning, proposal['details']['warning'])
                self.decide('discard')
        # A blank PAGE result is still reviewable as a completed, empty reading.
        self.import_xml(document(contents=''))
        self.decide('accept')
        self.assertEqual(self.view()['accepted'][0]['text'], '')

    def test_invalid_files_leave_the_item_and_record_alone(self):
        raw = document()
        root = raw.index(b'<p:PcGts')
        cases = [
            (document(namespace='2025-01-01'), 'not a PAGE XML export MultiWell can read'),
            (document(name='other.png'), 'different image'),
            (document(name='other/page.png'), 'exact filename'),
            (document(width=0), 'positive image dimensions'),
            (raw.replace(b'</p:PcGts>', b'<p:Page/></p:PcGts>'), 'invalid page structure'),
            (raw.replace(b'regionRef="first"', b'regionRef="absent"'), 'conflicting reading order'),
            (raw.replace(b'index:1;', b'index:0;'), 'conflicting reading order'),
            (raw[:root] + b'<!DOCTYPE PcGts SYSTEM "https://fixture.invalid/page.dtd">' + raw[root:], 'without a DTD'),
            (raw[:root] + b'<!DOCTYPE PcGts [<!ENTITY a "repeat"><!ENTITY b "&a;&a;">]>' +
             raw[root:].replace(b'Amber lighthouse', b'&b;'), 'without a DTD'),
            (raw[:root] + b'<!DOCTYPE PcGts [<!ENTITY e SYSTEM "file:///synthetic-do-not-open">]>' +
             raw[root:].replace(b'Amber lighthouse', b'&e;'), 'without a DTD'),
            (document(contents='<x>' * 64 + '</x>' * 64), 'too complex'),
            (raw + b' ' * (1024 * 1024), 'larger than 1 MB'),
            (raw[:-8], 'not readable XML'),
        ]
        for data, reason in cases:
            with self.subTest(reason=reason), self.assertRaisesRegex(TaskError, reason):
                self.import_xml(data)
        self.assertIsNone(self.store().load(self.path))
        self.assertEqual(self.photo.read_bytes(), self.original)

    def test_original_revision_and_active_revision_bind_acceptance(self):
        self.import_xml(document())
        opened = self.view()
        store = self.store()
        record = store.load(self.path)
        record.add_machine_revision('read_text', 'Accepted in another view', model='Fixture',
                                    instruction_version='reader.1', input_digest=record.meta['fingerprint'])
        store.save(record)
        with self.assertRaisesRegex(TaskError, 'imported reading changed'):
            self.decide('accept', opened)
        self.assertTrue(self.view()['pageXmlProposal']['activeChanged'])
        with self.assertRaisesRegex(TaskError, 'accepted reading changed'):
            self.decide('accept')
        self.decide('discard')

        self.import_xml(document())
        Image.new('RGB', (160, 100), 'black').save(self.photo)
        with self.assertRaisesRegex(TaskError, 'picture changed'):
            self.decide('accept')
        self.decide('discard')
        self.assertEqual(self.view()['accepted'][0]['text'], 'Accepted in another view')
