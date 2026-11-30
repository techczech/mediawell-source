"""Make searchable upgrades an invented deck through the local task and the real conversion."""
import hashlib
import json
from unittest import mock
import zipfile

from test_document_derived import PPTX_NOTES, needs_office
from test_vault_search import ONE, SearchBase
from rag_worker import desktop_inference, document_derived, task_embedding
from rag_worker.source_handles import SourceRefused
from rag_worker.task_input import item_parts
from rag_worker.task_models import ItemFailed


def fixture_deck(target, source='notes-reordered-hidden.pptx', replacements=()):
    with zipfile.ZipFile(PPTX_NOTES / source) as deck, zipfile.ZipFile(target, 'w') as made:
        for name in deck.namelist():
            data = deck.read(name)
            for part, before, after in replacements:
                if name == part:
                    assert before in data, name
                    data = data.replace(before, after)
            made.writestr(name, data)
    return target


@needs_office
class NotePlaces(SearchBase):
    def test_explicit_pass_upgrades_old_places_and_keeps_them_on_failure(self):
        name = 'deck.pptx'
        deck = fixture_deck(self.one / name, replacements=[
            ('ppt/notesSlides/notesSlide3.xml', b'<a:endParaRPr', b'<a:r><a:t>hidden-saffron</a:t></a:r><a:endParaRPr'),
        ])
        path = f'{ONE}/{name}'
        store, identity = self.identity(path)
        original = deck.read_bytes()

        def legacy_signature(_work, job, _transcript):
            return hashlib.sha256(json.dumps(['places-1', job.identity.fingerprint, 'deck', None, None]).encode()).hexdigest()

        def explicit_pass():
            return self.work(self.verb('makeSearchable')['runId'])

        with (mock.patch.object(task_embedding.EmbedWork, '_signature', legacy_signature),
              mock.patch.object(document_derived.Shelf, 'notes', return_value=[])):
            old = explicit_pass()
        self.assertEqual((old['done'], old['failed']), (1, 0), old)
        earlier = self.places(path)
        page_two = [row for row in earlier if row['slide'] == 2]
        self.assertEqual({row['view'] for row in page_two}, {'text', 'picture'})
        self.assertTrue(any('Lighthouse' in row['text'] for row in page_two))

        def unable_to_embed(inputs, query=False, batch_size=8):
            if any(isinstance(item, str) and 'NOTE-' in item for item in inputs):
                raise ItemFailed('Fixture note batch failed.')
            return self.embedder(inputs, query, batch_size)

        tools, _ = document_derived.tool_versions(document_derived.find_tools())
        key = document_derived.conversion_key(identity.fingerprint, tools, name)
        entry = self.record / '_multiwell' / 'derived' / key
        parked = entry.with_name('.fixture-withheld')
        entry.rename(parked)
        with mock.patch.object(document_derived, 'make', side_effect=SourceRefused('changed')):
            self.assertEqual(explicit_pass()['failed'], 1)
        parked.rename(entry)
        self.assertEqual(self.places(path), earlier)
        self.assertTrue(any('Lighthouse' in hit['text'] for hit in self.find('Lighthouse')['hits']))

        with mock.patch.object(desktop_inference, 'local_encode', unable_to_embed):
            failed = explicit_pass()
        self.assertEqual(failed['failed'], 1)
        run_items = self.verb('runItems', runId=failed['runId'])['items']
        self.assertEqual(run_items[0]['reason'], 'Fixture note batch failed.')
        self.assertTrue(set(row['signature'] for row in earlier).issubset(row['signature'] for row in self.places(path)))
        self.assertTrue(any('Lighthouse' in hit['text'] for hit in self.find('Lighthouse')['hits']))

        self.embedder.seen.clear()
        with (mock.patch.object(desktop_inference, 'encode', side_effect=AssertionError('Embedding followed network settings')),
              mock.patch.object(desktop_inference, 'destination', side_effect=AssertionError('Embedding asked for a network destination'))):
            self.assertEqual(explicit_pass()['done'], 1)
        final = self.places(path)
        notes = [row for row in final if 'speaker-note' in row['place']]
        self.assertEqual([(row['slide'], row['page'], row['view']) for row in notes],
                         [(1, 1, 'text'), (3, 2, 'text')])
        self.assertIn('NOTE-C', notes[1]['text'])
        self.assertEqual({row['input']: row['vector'] for row in final if row not in notes},
                         {row['input']: row['vector'] for row in earlier})
        self.assertTrue(all(isinstance(item, str) and 'NOTE-' in item for item in self.embedder.seen))
        self.assertNotIn('hidden-saffron', '\n'.join(row['text'] for row in final))
        self.assertEqual(len({row['signature'] for row in final}), 1)
        seen = len(self.embedder.seen)
        self.assertEqual(explicit_pass()['skipped'], 1)
        self.assertEqual((self.places(path), len(self.embedder.seen)), (final, seen))
        self.assertIsNone(store.load(path))

        payload = item_parts(store, identity)
        self.assertIn(b'Lighthouse', payload.words)
        self.assertNotIn(b'NOTE-', payload.words)
        self.assertNotIn(b'hidden-saffron', payload.words)
        self.assertEqual(list(self.one.iterdir()), [deck])
        self.assertEqual(deck.read_bytes(), original)
