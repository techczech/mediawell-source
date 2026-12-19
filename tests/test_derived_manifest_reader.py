"""Light checks for conversion shelf reads with generated manifests."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from rag_worker.document_derived import private_cache


FINGERPRINT = 'a' * 64
KEY = FINGERPRINT + '-pandoc'
MANIFEST = {
    'schema_version': 1, 'fingerprint': FINGERPRINT, 'format': 'epub',
    'tools': {'pandoc': 'fixture'}, 'made_at': '2026-12-02T12:00:00Z',
    'pdf': False, 'text': True, 'truncated': False, 'sheets': [],
}


class DerivedManifestReaderTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix='derived-manifest-')
        self.addCleanup(temp.cleanup)
        cache = Path(temp.name) / 'cache'
        self.shelf = private_cache(cache)
        self.addCleanup(self.shelf.close)
        entry = cache / KEY
        entry.mkdir()
        self.manifest = entry / 'manifest.json'

    def test_a_duplicate_manifest_field_is_unreadable_and_preserved(self):
        text = '{"text":false,' + json.dumps(MANIFEST)[1:]
        self.manifest.write_text(text)
        self.assertIsNone(self.shelf.manifest(KEY, FINGERPRINT))
        self.assertEqual(self.manifest.read_text(), text)

    def test_a_parser_depth_refusal_is_an_unreadable_manifest(self):
        text = json.dumps(MANIFEST)
        self.manifest.write_text(text)
        with patch('rag_worker.document_derived.json.loads', side_effect=RecursionError):
            self.assertIsNone(self.shelf.manifest(KEY, FINGERPRINT))
        self.assertEqual(self.manifest.read_text(), text)
        self.assertEqual(self.shelf.manifest(KEY, FINGERPRINT), MANIFEST)

    def test_retry_keeps_the_ambiguous_entry_and_publishes_a_plain_manifest(self):
        from rag_worker.document_tools import Made

        entry = self.manifest.parent
        raw = ('{"text":false,' + json.dumps(MANIFEST)[1:]).encode()
        prior_text = b'generated earlier conversion text'
        self.manifest.write_bytes(raw)
        (entry / 'text.md').write_bytes(prior_text)
        replacement = Made(text='generated retry conversion text')
        self.shelf.publish(KEY, {**MANIFEST, 'schema_version': 2, 'notes': False}, replacement)
        self.assertEqual(self.shelf.text(KEY), replacement.text)
        self.assertEqual(self.shelf.manifest(KEY, FINGERPRINT)['schema_version'], 2)

        retained, = list(entry.parent.glob('.rejected-*'))
        self.assertEqual((retained / 'text.md').read_bytes(), prior_text)
        self.assertEqual((retained / 'manifest.json').read_bytes(), raw)

    def test_index_reads_pdf_and_notes_from_the_entry_it_opened(self):
        from rag_worker import slide_conversion
        from rag_worker.document_tools import Tools
        from rag_worker.vault_record import ItemIdentity

        identity = ItemIdentity(FINGERPRINT, 'deck.pptx', 'document', 1)
        entry = self.manifest.parent.with_name(FINGERPRINT + '-libreoffice+notes')
        manifest = dict(MANIFEST, schema_version=2, format='slides', pdf=True, notes=True, text=False)

        def install(label):
            entry.mkdir()
            (entry / 'manifest.json').write_text(json.dumps(dict(manifest, tools={'LibreOffice': label})))
            (entry / 'slides.pdf').write_bytes(b'%PDF-' + label.encode())
            (entry / 'notes.json').write_text(json.dumps([dict(slide=1, page=1, notes=label, cut=False)]))

        install('first')
        read = self.shelf.manifest

        def swap_after_read(*args, **kwargs):
            found = read(*args, **kwargs)
            entry.rename(entry.with_name('parked'))
            install('second')
            return found

        with patch.object(self.shelf, 'manifest', side_effect=swap_after_read), tempfile.TemporaryFile() as target:
            kept = slide_conversion.resolve(identity, Tools('office'), 'index', shelf=self.shelf, target_fd=target.fileno())
            target.seek(0)
            self.assertEqual(target.read(), b'%PDF-first')
            self.assertEqual(kept.tools, {'LibreOffice': 'first'})
            self.assertEqual(kept.notes[0]['notes'], 'first')
