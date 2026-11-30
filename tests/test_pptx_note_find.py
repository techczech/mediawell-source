"""Both vault search routes return a note's own slide and current viewer destination."""
import os
from unittest import mock

from fastapi import FastAPI
from fastapi.testclient import TestClient

from test_document_derived import needs_office
from test_pptx_note_places import fixture_deck
from test_vault_search import ONE, TWO, VAULT, SearchBase
from rag_worker import browse_api, desktop_api, desktop_inference, task_runner


@needs_office
class NoteFind(SearchBase):
    def test_two_decks_exact_words_and_meaning_with_current_grants(self):
        first_note, second_note = 'copper quaternion', 'velvet astrolabe'
        after_hidden = 'ppt/notesSlides/notesSlide1.xml'
        after_hidden_text = b'NOTE-C: close on the lighthouse photograph.'
        first = fixture_deck(self.one / 'after-hidden.pptx', replacements=[
            (after_hidden, after_hidden_text, first_note.encode()),
        ])
        second = fixture_deck(self.two / 'all-visible.pptx', 'notes-reordered.pptx', replacements=[
            ('ppt/notesSlides/notesSlide2.xml', b'NOTE-A: mention the tide tables first.', second_note.encode()),
        ])
        first_path, second_path = f'{ONE}/{first.name}', f'{TWO}/{second.name}'
        place = self.place()
        grant = {'vaultId': place.vault_id, 'epoch': place.epoch, 'record': place.record, 'folders': list(place.folders)}
        app = FastAPI()
        app.include_router(browse_api.control)
        token = 'fixture-control'

        with (TestClient(app) as client,
              mock.patch.object(browse_api, 'CONTROL', token),
              mock.patch.object(desktop_api, 'manager', self.manager),
              mock.patch.dict(task_runner._fences, {}, clear=True),
              mock.patch.object(desktop_inference, 'encode', side_effect=AssertionError('Used routed inference')),
              mock.patch.object(desktop_inference, 'destination', side_effect=AssertionError('Requested a destination'))):
            headers = {browse_api.CONTROL_HEADER: token}

            def post(route, body):
                return client.post(f'/api/browse-control/{route}', json=body, headers=headers)

            def find(method, query, selected=grant, status=200):
                before = len(self.embedder.seen)
                response = post('find', {'method': method, 'query': query, 'vaults': [selected]})
                self.assertEqual(response.status_code, status, response.text)
                if method == 'words':
                    self.assertEqual(len(self.embedder.seen), before)
                return response.json()

            indexed = self.work(self.verb('makeSearchable')['runId'])
            self.assertEqual((indexed['done'], indexed['failed']), (2, 0), indexed)
            for method in ('words', 'meaning'):
                with self.subTest(method=method):
                    for phrase, path, slide, page in ((first_note, first_path, 3, 2), (second_note, second_path, 1, 1)):
                        hits = find(method, phrase)['hits']
                        hit = next((hit for hit in hits if hit['path'] == path and hit['text'] == phrase), None)
                        self.assertIsNotNone(hit, hits)
                        self.assertEqual(hit['kind'], 'document')
                        self.assertEqual(hit['place'], {'kind': 'speaker-note', 'slide': slide, 'page': page, 'passage': 1})
                        if method == 'words':
                            self.assertEqual(hit['match']['source'], 'place')
                    ordinary = next(hit for hit in find(method, 'Lighthouse')['hits']
                                    if hit['path'] == first_path and 'Lighthouse' in hit['text'])
                    self.assertEqual(ordinary['place'], {'slide': 2, 'passage': 1})

            seen = first.stat()
            replacement = fixture_deck(self.base_path / 'replacement.pptx', replacements=[
                (after_hidden, after_hidden_text, b'silver quaternion'),
            ])
            self.assertEqual(replacement.stat().st_size, seen.st_size)
            replacement.replace(first)
            os.utime(first, ns=(seen.st_atime_ns, seen.st_mtime_ns))
            for method in ('words', 'meaning'):
                hits = find(method, first_note)['hits']
                self.assertFalse(any(hit['path'] == first_path and hit['place'].get('kind') == 'speaker-note' for hit in hits))
                self.assertTrue(any(hit['path'] == second_path and hit['text'] == second_note
                                    for hit in find(method, second_note)['hits']))

            denied = client.post('/api/browse-control/find', json={'method': 'words', 'query': second_note, 'vaults': [grant]})
            self.assertIn(denied.status_code, (401, 403))
            released = post('task-revoke', {'vaultId': VAULT, 'epoch': place.epoch + 1})
            self.assertEqual(released.status_code, 200, released.text)
            retained = grant | {'epoch': place.epoch + 1, 'folders': list(place.folders[:1])}
            for method in ('words', 'meaning'):
                self.assertEqual(find(method, second_note)['hits'], [])
                self.assertFalse(any(hit['path'] == second_path for hit in find(method, second_note, retained)['hits']))

            closed = post('index-close', {'vaultId': VAULT})
            self.assertEqual(closed.status_code, 200, closed.text)
            for method in ('words', 'meaning'):
                self.assertNotIn('hits', find(method, second_note, retained, status=409))
