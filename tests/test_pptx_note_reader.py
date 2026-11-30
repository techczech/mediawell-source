"""The local index reader and the document viewer use the same derived conversion."""
import json
import tempfile
from unittest import mock

from test_document_derived import FOLDER_ID, PPTX_NOTES, Samples, document_derived
from rag_worker.document_tools import tool_versions
from rag_worker.source_handles import SourceRefused
from rag_worker.vault_record import RecordStore


class IndexReader(Samples):
    def test_checked_notes_and_pdf_for_the_same_revision(self):
        hidden = 'notes-reordered-hidden.pptx'
        visible = 'notes-reordered.pptx'
        for name in (hidden, visible):
            (self.samples / name).write_bytes((PPTX_NOTES / name).read_bytes())
        folder, record, registry, location = self.vault_copy(hidden, visible)
        originals = {file.name: file.read_bytes() for file in folder.iterdir()}
        store = RecordStore.for_vault(record, {FOLDER_ID: folder})
        self.addCleanup(store.close)
        identity = store.identify(f'{FOLDER_ID}/{hidden}')
        tools, versions = tool_versions(self.tools)
        shelf = record / '_multiwell' / 'derived'
        old = shelf / f'{identity.fingerprint}-{tools.signature}'
        old.mkdir(parents=True)
        (old / 'manifest.json').write_text(json.dumps({
            'schema_version': 1, 'fingerprint': identity.fingerprint, 'format': 'slides',
            'tools': versions, 'made_at': '2026-11-28T11:00:00Z', 'pdf': True,
            'text': False, 'truncated': False, 'sheets': [],
        }))
        earlier = b'%PDF-1.7 earlier slide export'
        (old / 'slides.pdf').write_bytes(earlier)

        def indexed(item):
            with tempfile.TemporaryFile() as pdf:
                notes = document_derived.indexed_slides_pdf(store, item, pdf.fileno(), tools=tools)
                pdf.seek(0)
                return pdf.read(), notes

        self.assertEqual(indexed(identity), (earlier, []))
        conversions, _ = self.service(registry)
        rows = self.items(registry, location)
        answer = self.settled(conversions, rows[hidden])
        self.assertEqual(answer['state'], 'ready', answer)
        pdf, notes = indexed(identity)
        self.assertEqual(pdf, self.bytes_of(conversions, rows[hidden], 'pdf', answer['pdfBytes']))
        self.assertEqual([(note['slide'], note['page']) for note in notes], [(1, 1), (2, None), (3, 2)])
        self.assertIn('NOTE-A', notes[0]['notes'])
        self.assertEqual(notes[1]['notes'], '')
        self.assertIn('NOTE-C', notes[2]['notes'])
        self.assertEqual((old / 'slides.pdf').read_bytes(), earlier)

        with mock.patch('rag_worker.pdf_pages.prepared_page_count', return_value=2):
            answer = self.settled(conversions, rows[visible])
        self.assertEqual((answer['state'], answer['notesBytes']), ('ready', 0))
        self.assertEqual(indexed(store.identify(f'{FOLDER_ID}/{visible}')),
                         (self.bytes_of(conversions, rows[visible], 'pdf', answer['pdfBytes']), []))

        self.assertEqual([file.name for file in record.iterdir()], ['_multiwell'])
        self.assertEqual([file.name for file in (record / '_multiwell').iterdir()], ['derived'])
        self.assertEqual({file.name: file.read_bytes() for file in folder.iterdir()}, originals)
        (folder / hidden).write_bytes(originals[visible])
        with self.assertRaises(SourceRefused) as refused:
            indexed(identity)
        self.assertEqual(refused.exception.reason, 'changed')
