"""Canonical person tags through the organisation writer and the vault query."""
from pathlib import Path
from tempfile import TemporaryDirectory
import unicodedata
import unittest

from rag_worker.organisation_store import Organisation
from rag_worker.vault_record import RecordStore
from rag_worker.vault_tag_browse import CheckedDirectory, TagFolder, VaultTagScope, query_vault_tags


def checked(path):
    info = path.stat()
    return CheckedDirectory(str(path), info.st_dev, info.st_ino)


class CanonicalTagSavesTests(unittest.TestCase):
    def test_canonical_save_and_legacy_browse_use_one_person_tag(self):
        composed = 'Café'
        decomposed = unicodedata.normalize('NFD', composed)
        self.assertNotEqual(composed, decomposed)
        folder = '1' * 32
        with TemporaryDirectory(prefix='canonical-tags-') as scratch:
            central, source = Path(scratch) / 'record', Path(scratch) / 'source'
            central.mkdir()
            source.mkdir()
            store = RecordStore.for_vault(central, {folder: source})
            self.addCleanup(store.close)

            def original(name):
                (source / name).write_text('Invented document.\n', encoding='utf-8')
                return f'{folder}/{name}'

            legacy = original('a-legacy.txt')
            record = store.create(store.identify(legacy))
            record.set_tags([decomposed, composed])
            store.save(record)
            self.assertEqual(store.load(legacy).tags, [decomposed, composed])
            legacy_file = central / store.record_file(legacy)
            legacy_bytes = legacy_file.read_bytes()
            legacy_mtime = legacy_file.stat().st_mtime_ns

            model_only = original('model-only.txt')
            record = store.create(store.identify(model_only))
            proposal = record.propose('tags', f'{decomposed}, Model only', model='example',
                                      instruction_version='v1', input_digest=record.meta['fingerprint'])
            record.accept_proposal(proposal)
            store.save(record)
            self.assertEqual(store.load(model_only).row(store.record_file(model_only)).machine_tags,
                             (decomposed, 'Model only'))

            new = original('b-saved.txt')
            saved = Organisation(store, {folder}).set_categories(new, [f' {decomposed} ', composed], None)
            self.assertEqual(saved['tags']['person'], [composed])
            self.assertEqual(store.load(new).tags, [composed])

            scope = VaultTagScope('a' * 32, 1, checked(central), (TagFolder(folder, checked(source)),))
            current = lambda: scope
            page = query_vault_tags(current, tag=decomposed, limit=1)
            self.assertEqual((page['status'], page['matches']), ('complete', 2))
            self.assertEqual(page['tags'], [{'tag': composed, 'total': 2, 'notChecked': 0}])
            self.assertEqual(page['items'][0]['path'], legacy)
            self.assertIsNotNone(page['nextCursor'])
            second = query_vault_tags(current, tag=composed, limit=1, cursor=page['nextCursor'])
            self.assertEqual([row['path'] for row in second['items']], [new])
            self.assertIsNone(second['nextCursor'])
            self.assertEqual(legacy_file.read_bytes(), legacy_bytes)
            self.assertEqual(legacy_file.stat().st_mtime_ns, legacy_mtime)
