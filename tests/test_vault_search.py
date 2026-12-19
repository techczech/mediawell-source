"""Embedding as a task, the places it makes, and finding them. Made-up items in temporary folders.

No model runs and none is loaded: `local_encode` is replaced by a stable fake of the right shape.
PDFs are made here and read by the real sandboxed reader; video by the bundled ffmpeg.
"""
import asyncio
import base64
from contextlib import contextmanager
from dataclasses import replace
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import textwrap
import threading
import time
import unittest
from unittest import mock

import numpy as np
from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from rag_worker import desktop_inference, desktop_models, embedding_pieces, embedding_space, exact_text, index_places, pdf_pages, pptx_indexing, task_embedding, task_input, task_ledger as ledger, task_models  # noqa: E402
from rag_worker.document_derived import Shelf  # noqa: E402
from rag_worker.document_tools import Made  # noqa: E402
from rag_worker.storage import database, index_root  # noqa: E402
from rag_worker.task_input import frame_times, item_parts  # noqa: E402
from rag_worker.task_models import THIS_MAC, ModelInfo, ModelResult  # noqa: E402
from rag_worker.task_execution import run_items  # noqa: E402
from rag_worker.task_runner import find_places, find_words, vault_store  # noqa: E402
from rag_worker.task_store import TaskError  # noqa: E402
from rag_worker.vault_index import VaultNotOpen, indexes  # noqa: E402
from test_task_runner import FAKE, HAS_SIPS, ONE, ROOT, TWO, VAULT, Base, heic, write  # noqa: E402
from tests.engine_test_tools import require_tool  # noqa: E402

OTHER_VAULT = 'b' * 32
FFMPEG = shutil.which('ffmpeg') or ''
SEARCH_TASK = {'name': 'Find', 'instruction': 'Index', 'model': embedding_space.SEARCH_MODEL, 'output': {'kind': 'embedding'}, 'scope': {'type': 'vault'}, 'review': False}


def fake_vector(item):
    """The same input always gives the same unit vector. Words share dimensions with what they repeat."""
    raw = item['image'] if isinstance(item, dict) else item
    seed = hashlib.sha256(raw if isinstance(raw, bytes) else raw.encode()).digest()
    values = np.random.default_rng(list(seed)).normal(size=768).astype(np.float32)
    if not isinstance(item, dict):
        for word in item.lower().replace('|', ' ').split():
            values[int(hashlib.sha256(word.encode()).hexdigest(), 16) % 768] += 40
    return values / np.linalg.norm(values)


class FakeEmbedder:
    def __init__(self):
        self.seen, self.fail_after = [], None

    def __call__(self, inputs, query=False, batch_size=8):
        self.seen += list(inputs)
        if self.fail_after is not None and len(self.seen) > self.fail_after:
            raise KeyboardInterrupt
        return np.stack([fake_vector(item) for item in inputs])


def text_pdf(*pages):
    """A PDF of text pages, written out by hand. A page of None is empty."""
    objects, kids = [b'<</Type/Catalog/Pages 2 0 R>>', None], []
    font = b'<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'
    objects.append(font)
    for words in pages:
        body = b'' if words is None else f'BT /F1 18 Tf 40 700 Td ({words}) Tj ET'.encode()
        objects.append(b'<</Length %d>>\nstream\n%s\nendstream' % (len(body), body))
        objects.append(b'<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 3 0 R>>>>/Contents %d 0 R>>' % (len(objects)))
        kids.append(b'%d 0 R' % len(objects))
    objects[1] = b'<</Type/Pages/Kids[%s]/Count %d>>' % (b' '.join(kids), len(kids))
    out, offsets = b'%PDF-1.4\n', []
    for number, body in enumerate(objects, 1):
        offsets.append(len(out))
        out += b'%d 0 obj\n%s\nendobj\n' % (number, body)
    start = len(out)
    out += b'xref\n0 %d\n0000000000 65535 f \n' % (len(objects) + 1) + b''.join(b'%010d 00000 n \n' % offset for offset in offsets)
    return out + b'trailer<</Size %d/Root 1 0 R>>\nstartxref\n%d\n%%%%EOF\n' % (len(objects) + 1, start)


def picture(colour='navy', size=(320, 240), fmt='PNG'):
    image = Image.new('RGB', size, 'white')
    ImageDraw.Draw(image).ellipse((40, 40, 200, 200), fill=colour)
    stream = io.BytesIO()
    image.save(stream, format=fmt)
    return stream.getvalue()


def scanned_pdf(colour='navy'):
    """A page that is only a picture, as a scanner makes."""
    stream = io.BytesIO()
    Image.open(io.BytesIO(picture(colour))).save(stream, format='PDF')
    return stream.getvalue()


class SearchBase(Base):
    def setUp(self):
        super().setUp()
        self.embedder = FakeEmbedder()
        patcher = mock.patch.object(desktop_inference, 'local_encode', self.embedder)
        patcher.start()
        self.addCleanup(patcher.stop)
        ready = {'id': 'embedding', 'name': 'Recording search', 'size_bytes': 1525810123, 'status': 'ready', 'packages_ready': True}
        self.model_state = dict(ready)
        patcher = mock.patch.object(desktop_models, 'model_state', lambda key: self.model_state)
        patcher.start()
        self.addCleanup(patcher.stop)
        if FFMPEG:
            patcher = mock.patch.dict(os.environ, {'SESSION_SEARCH_FFMPEG': FFMPEG, 'SESSION_SEARCH_FFPROBE': shutil.which('ffprobe') or ''})
            patcher.start()
            self.addCleanup(patcher.stop)

    def searchable(self, spec=SEARCH_TASK, cancelled=lambda: False):
        task = self.verb('create', spec=spec)
        view = self.verb('run', taskId=task['id'])
        return task, self.work(view['runId'], cancelled)

    def rerun(self, task):
        view = self.verb('run', taskId=task['id'])
        return self.work(view['runId'])

    def places(self, path=None):
        with indexes.using(VAULT), database() as db:
            rows = db.execute('SELECT * FROM index_places ORDER BY path,place').fetchall()
        return [dict(row) for row in rows if path is None or row['path'] == path]

    def find(self, query=None, picture=None, vaults=(VAULT,), **kwargs):
        return find_places([replace(self.place(), vault_id=vault) for vault in vaults], query, picture, **kwargs)

    def rebuild(self):
        return self.verb('rebuildIndex', nonce=self.verb('askRebuild')['nonce'])

    def video(self, rel, seconds=8):
        ffmpeg = require_tool(self, 'ffmpeg')
        require_tool(self, 'ffprobe')
        path = self.one / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        # The bundled ffmpeg accepts raw frames but has no lavfi input device.
        width, height, rate = 160, 120, 4
        frames = b''.join(bytes((frame * 17 % 256, 80, 160)) * (width * height) for frame in range(seconds * rate))
        subprocess.run([ffmpeg, '-nostdin', '-v', 'error', '-f', 'rawvideo', '-pixel_format', 'rgb24',
                        '-video_size', f'{width}x{height}', '-framerate', str(rate), '-i', 'pipe:0',
                        '-c:v', 'mpeg4', '-pix_fmt', 'yuv420p', str(path)],
                       input=frames, check=True, capture_output=True, timeout=20)
        return f'{ONE}/{rel}'

    def identity(self, path):
        store = self.store()
        return store, store.identify(path)


class EveryKindTests(SearchBase):
    def test_every_kind_goes_into_the_one_space_with_its_place(self):
        write(self.one, 'notes.txt', 'the harbour lantern was lit at dusk')
        write(self.one, 'paper.pdf', text_pdf('the lighthouse keeper wrote a long report about storms', 'the second page is about shipping lanes at night'))
        write(self.one, 'scan.pdf', scanned_pdf())
        write(self.one, 'photo.png', picture())
        _task, view = self.searchable()
        self.assertEqual((view['state'], view['failed']), ('finished', 0))
        rows = self.places()
        self.assertTrue(all(len(row['vector']) == 768 * 4 for row in rows))
        self.assertEqual({row['space'] for row in rows}, {embedding_space.space_for().id})
        pages = {row['page']: row for row in self.places(f'{ONE}/paper.pdf')}
        self.assertEqual(sorted(pages), [1, 2])
        self.assertEqual(pages[2]['view'], 'text')
        self.assertIn('shipping lanes', pages[2]['text'])
        scan = self.places(f'{ONE}/scan.pdf')
        self.assertEqual([(row['page'], row['view']) for row in scan], [(1, 'picture')])
        self.assertEqual([row['view'] for row in self.places(f'{ONE}/photo.png')], ['picture'])
        self.assertEqual(self.places(f'{ONE}/notes.txt')[0]['passage'], 1)
        record = self.record / ONE
        self.assertFalse(record.exists(), 'vectors are not record entries')

    @unittest.skipUnless(HAS_SIPS, 'needs macOS sips')
    def test_a_heic_picture_is_embedded_through_a_jpeg_copy(self):
        original = write(self.one, 'photo.heic', heic())
        before = original.read_bytes()
        with mock.patch('rag_worker.storage.DATA', self.base_path):
            _task, view = self.searchable()
        self.assertEqual((view['state'], view['failed']), ('finished', 0))
        self.assertEqual([row['view'] for row in self.places(f'{ONE}/photo.heic')], ['picture'])
        self.assertEqual(original.read_bytes(), before)
        self.assertEqual([p.name for p in self.base_path.glob('.convert-*')], [], 'the private copy is removed')

    def test_a_text_place_is_in_the_form_the_space_says(self):
        write(self.one, 'a/notes.txt', 'plain words')
        self.searchable()
        self.assertIn('title: notes | text: plain words', self.embedder.seen)

    def test_no_item_count_limit_and_a_large_vault_starts_in_one_action(self):
        for number in range(1240):
            write(self.one, f'pile/note-{number:04d}.txt', f'item number {number}')
        view = self.verb('makeSearchable')
        self.assertEqual(self.manager.started[-1]['run_id'], view['runId'])
        done = self.work(view['runId'])
        self.assertEqual((done['total'], done['done'], done['failed']), (1240, 1240, 0))
        self.assertEqual(self.verb('searchCoverage')['total']['embedded'], 1240)

    def test_frames_at_the_stated_interval_and_a_timed_transcript(self):
        path = self.video('talk.mp4', seconds=8)
        fingerprint = hashlib.sha256((self.one / 'talk.mp4').read_bytes()).hexdigest()
        with indexes.using(VAULT), database() as db:
            db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,source_name,has_audio,media_kind) VALUES('r1','t','/x',?,8,1,'t',0,'video')", (fingerprint,))
            root = index_root()
        (root / 'transcripts').mkdir(exist_ok=True)
        (root / 'transcripts' / 'r1.json').write_text(json.dumps({'source_sha256': fingerprint, 'engine': 'Imported', 'cues': [
            {'start': 1, 'end': 3, 'text': 'the first words'}, {'start': 5, 'end': 7, 'text': 'and the last'}]}))
        task, view = self.searchable(SEARCH_TASK | {'output': {'kind': 'embedding', 'frame_seconds': 2}})
        self.assertEqual((view['failed'], view['done']), (0, 1))
        rows = self.places(path)
        frames = sorted(row['time'] for row in rows if row['view'] == 'picture')
        self.assertEqual(frames, [1, 3, 5, 7])
        spoken = [row for row in rows if row['view'] == 'text']
        self.assertEqual([(row['start'], row['end']) for row in spoken], [(1, 7)])
        self.assertEqual(task['output']['frame_seconds'], 2)

    def test_recording_without_a_transcript_fails_alone_and_says_why(self):
        write(self.one, 'talk.mp3', b'ID3 not really audio')
        write(self.one, 'notes.txt', 'words')
        _task, view = self.searchable()
        self.assertEqual((view['done'], view['failed']), (1, 1))
        self.assertEqual(self.verb('failures', runId=view['runId'])['failures'][0]['reason'], task_embedding.NO_TRANSCRIPT)

    def test_a_transcript_in_the_record_is_used_and_a_new_one_re_embeds(self):
        write(self.one, 'talk.mp3', b'ID3 not really audio')
        store, identity = self.identity(f'{ONE}/talk.mp3')
        record = store.create(identity)
        record.add_machine_revision('transcript', 'spoken words in the record', model='m', instruction_version='v1', input_digest=identity.fingerprint)
        store.save(record)
        task, view = self.searchable()
        self.assertEqual(view['done'], 1)
        self.assertEqual([row['text'] for row in self.places(f'{ONE}/talk.mp3')], ['spoken words in the record'])
        record = store.load(f'{ONE}/talk.mp3')
        record.add_machine_revision('transcript', 'better words now', model='m', instruction_version='v2', input_digest=identity.fingerprint)
        store.save(record)
        self.rerun(task)
        self.assertEqual([row['text'] for row in self.places(f'{ONE}/talk.mp3')], ['better words now'])

    def test_a_document_goes_through_converted_text_and_writes_no_record(self):
        write(self.one, 'page.html', '<html><body><p>an old letter about herring</p></body></html>')
        self.searchable()
        self.assertIn('herring', self.places(f'{ONE}/page.html')[0]['text'])
        self.assertEqual(self.records(), [])

    def test_slides_by_page_from_the_kept_pdf(self):
        write(self.one, 'deck.pptx', b'PK\x03\x04 not really a deck')
        store, identity = self.identity(f'{ONE}/deck.pptx')
        with tempfile.TemporaryDirectory() as folder:
            pdf = Path(folder) / 'slides.pdf'
            pdf.write_bytes(text_pdf('first slide about the voyage home', None))
            from rag_worker.document_derived import _manifest
            from rag_worker.document_tools import Tools
            tools = Tools()
            key = f'{identity.fingerprint}-{tools.signature}'
            made = Made(pdf=str(pdf), text='deck words')
            with Shelf(store.derived_folder(create=True)) as shelf:
                shelf.publish(key, _manifest(identity.fingerprint, 'slides', {}, made), made)
            with mock.patch('rag_worker.document_derived.find_tools', lambda: tools), mock.patch('rag_worker.document_derived.tool_versions', lambda found: (found, {})):
                self.searchable()
        rows = self.places(f'{ONE}/deck.pptx')
        self.assertEqual(sorted((row['slide'], row['view']) for row in rows), [(1, 'picture'), (1, 'text')], 'an empty slide is no place')

    def test_pandoc_upgrade_keeps_the_pdf_and_checked_notes_without_office(self):
        from rag_worker import document_derived, document_tools
        from rag_worker.task_input import item_content

        write(self.one, 'deck.pptx', b'PK\x03\x04 synthetic deck')
        path = f'{ONE}/deck.pptx'
        store, identity = self.identity(path)
        tools = document_tools.Tools(None, 'pandoc')
        versions = {'pandoc': '3.14'}
        dirty = 'Slide words\n\n<div class="notes">\n\nprivate words\n\n</div>'
        notes = [dict(slide=1, page=1, notes='checked words', cut=False)]
        pdf = self.base_path / 'slides.pdf'
        pdf.write_bytes(text_pdf('first slide about the voyage home'))
        with (mock.patch.object(document_derived, 'tool_versions', return_value=(tools, versions)),
              mock.patch.object(document_derived, 'make', return_value=Made(text='Slide words'))):
            # A Pandoc-only pass under the previous signature left notes in an ordinary passage.
            with (mock.patch.object(pptx_indexing, 'PPTX_NOTES_VERSION', 'pptx-notes-1'),
                  mock.patch.object(document_derived, 'conversion_key', return_value=f'{identity.fingerprint}-pandoc+notes'),
                  mock.patch.object(document_derived, 'make', return_value=Made(text=dirty))):
                task, first = self.searchable()
            self.assertEqual(first['done'], 1)
            self.assertIn('private words', self.places(path)[0]['text'])
            old = Made(pdf=str(pdf), text=dirty, notes=notes)
            old_key = f'{identity.fingerprint}-libreoffice+pandoc+notes'
            with Shelf(store.derived_folder(create=True)) as shelf:
                previous = document_derived._manifest(identity.fingerprint, 'slides', versions | {'LibreOffice': '26.8'}, old)
                shelf.publish(old_key, previous, old)
            self.assertEqual(self.verb('searchPlan')['toDo'], {'document': 1})
            self.assertEqual(self.rerun(task)['done'], 1)
            rows = self.places(path)
            self.assertEqual(sorted(row['view'] for row in rows), ['picture', 'text', 'text'])
            self.assertEqual([row['text'] for row in rows if 'speaker-note' in row['place']], ['checked words'])
            self.assertFalse(any('private words' in row['text'] for row in rows))
            self.assertEqual(item_content(store, identity, keep=False), b'Slide words')
            key = document_derived.conversion_key(identity.fingerprint, tools, path)
            with Shelf(store.derived_folder()) as shelf:
                self.assertEqual(shelf.read(key, 'slides.pdf', 0, 4096)[0], pdf.read_bytes())
                self.assertEqual(shelf.notes(key, parsed=True), notes)
                self.assertEqual(shelf.text(old_key), dirty)


class RefusalTests(SearchBase):
    def test_sql_names_and_reserved_folders_stay_out(self):
        write(self.one, 'dump.sql', 'SELECT 1')
        write(self.one, 'dump.sql.txt', 'SELECT 1')
        write(self.one, 'sql.d/x.sql/inner.txt', 'hidden')
        write(self.one, '_multiwell/notes.txt', 'reserved')
        write(self.one, 'ok.txt', 'seen')
        _task, view = self.searchable()
        self.assertEqual(view['total'], 1)
        self.assertEqual({row['path'] for row in self.places()}, {f'{ONE}/ok.txt'})

    def test_a_dump_header_is_refused_however_it_is_named(self):
        write(self.one, 'looks-fine.txt', '-- MySQL dump 10.13\nINSERT')
        _task, view = self.searchable()
        self.assertEqual(view['failed'], 1)
        self.assertEqual(self.places(), [])

    def test_a_damaged_pdf_fails_for_that_file_only_with_a_reason(self):
        write(self.one, 'bad.pdf', b'%PDF-1.4\n' + os.urandom(800))
        write(self.one, 'good.pdf', text_pdf('a good page of perfectly readable words'))
        _task, view = self.searchable()
        self.assertEqual((view['done'], view['failed']), (1, 1))
        self.assertEqual(self.verb('failures', runId=view['runId'])['failures'], [{'path': f'{ONE}/bad.pdf', 'kind': 'pdf', 'reason': task_input.UNREADABLE}])

    def test_nothing_changes_in_the_folders_or_the_record(self):
        write(self.one, 'paper.pdf', text_pdf('a page of perfectly readable words'))
        write(self.one, 'photo.png', picture())
        before = self.tree()
        self.searchable()
        self.assertEqual(self.tree(), before)
        self.assertEqual([p for p in self.record.rglob('*') if p.is_file() and p.name != 'tasks.md' and 'mw-' not in p.name], [])

    def test_only_the_search_model_makes_vectors_and_it_makes_nothing_else(self):
        with self.assertRaises(TaskError):
            self.verb('create', spec=SEARCH_TASK | {'model': FAKE})
        with self.assertRaises(TaskError):
            self.verb('create', spec=SEARCH_TASK | {'output': {'kind': 'description'}})
        task = self.verb('create', spec=SEARCH_TASK)
        with self.assertRaises(TaskError):
            self.verb('sample', taskId=task['id'], candidates=[{'model': FAKE, 'instruction': 'x'}])

    def test_frame_interval_has_limits(self):
        for bad in (0, 3601, 1.5, '30', True):
            with self.assertRaises(TaskError):
                self.verb('create', spec=SEARCH_TASK | {'output': {'kind': 'embedding', 'frame_seconds': bad}})


class ResumingTests(SearchBase):
    def test_interrupted_work_resumes_without_repeating(self):
        for name in ('a', 'b', 'c'):
            write(self.one, f'{name}.txt', f'words of item {name}')
        calls = []

        def stop_after_one():
            calls.append(1)
            return len(calls) > 3       # one look before each item, and one before and after each batch
        task, view = self.searchable(cancelled=stop_after_one)
        self.assertEqual((view['state'], view['done']), ('paused', 1))
        seen = len(self.embedder.seen)
        run = self.verb('run', taskId=task['id'])
        self.assertEqual(run['runId'], view['runId'])
        done = self.work(run['runId'])
        self.assertEqual((done['state'], done['done']), ('finished', 3))
        self.assertEqual(len(self.embedder.seen), seen + 2, 'the first item is not embedded again')

    def test_a_long_item_stopped_part_way_keeps_its_batches_and_is_not_found_until_whole(self):
        write(self.one, 'long.txt', '\n\n'.join('paragraph ' + ' '.join(f'word{n}x{i}' for i in range(300)) for n in range(60)))
        task = self.verb('create', spec=SEARCH_TASK)
        run_id = self.verb('run', taskId=task['id'])['runId']
        ticks = iter([False, False, False, True, True, True, True])     # the item starts, then pause falls between batches
        view = self.work(run_id, lambda: next(ticks))
        self.assertEqual(view['state'], 'paused')
        stored = self.places()
        self.assertTrue(stored)
        self.assertEqual(self.find('paragraph')['hits'], [])
        seen = len(self.embedder.seen)
        self.assertEqual(self.work(self.verb('run', taskId=task['id'])['runId'])['state'], 'finished')
        total = len(self.places())
        self.assertEqual(len(self.embedder.seen) - seen, total - len(stored), 'each stored batch is not embedded again')
        self.assertTrue(self.find('paragraph')['hits'])

    def test_finished_items_are_skipped_by_a_second_run(self):
        write(self.one, 'a.txt', 'words')
        task, _view = self.searchable()
        seen = len(self.embedder.seen)
        again = self.rerun(task)
        self.assertEqual((again['skipped'], len(self.embedder.seen)), (1, seen))

    def test_a_changed_item_is_embedded_again_and_loses_its_old_places(self):
        path = write(self.one, 'a.txt', 'first words')
        task, _view = self.searchable()
        write(self.one, 'a.txt', 'quite different now')
        self.assertEqual(self.verb('searchCoverage')['total']['changed'], 1)
        self.rerun(task)
        self.assertEqual([row['text'] for row in self.places()], ['quite different now'])
        self.assertEqual(self.verb('searchCoverage')['total'], {'items': 1, 'embedded': 1, 'changed': 0, 'waiting': 0, 'places': 1, 'words': 1})
        self.assertTrue(path.exists())

    def test_an_item_with_only_a_new_date_is_not_embedded_again(self):
        path = write(self.one, 'a.txt', 'same words')
        task, _view = self.searchable()
        os.utime(path, (1_000_000, 1_000_000))
        seen = len(self.embedder.seen)
        self.rerun(task)
        self.assertEqual(len(self.embedder.seen), seen)
        self.assertEqual(self.verb('searchCoverage')['total']['changed'], 0)

    def test_a_changed_item_is_not_found_by_its_old_words_and_its_old_places_stay_until_it_is_done(self):
        write(self.one, 'a.txt', 'old lantern words')
        task, _view = self.searchable()
        write(self.one, 'a.txt', 'new words about herring')
        self.embedder.fail_after = len(self.embedder.seen)
        run_id = self.verb('run', taskId=task['id'])['runId']
        with self.assertRaises(KeyboardInterrupt):
            self.work(run_id)
        self.embedder.fail_after = None
        self.assertEqual(self.find('lantern')['hits'], [])
        self.assertIn('old lantern words', [row['text'] for row in self.places()])

    def test_a_removed_item_leaves_the_index(self):
        gone = write(self.one, 'gone.txt', 'going soon')
        write(self.one, 'stays.txt', 'staying')
        task, _view = self.searchable()
        gone.unlink()
        self.assertEqual(self.verb('searchCoverage')['removed'], 1)
        self.rerun(task)
        self.assertEqual({row['path'] for row in self.places()}, {f'{ONE}/stays.txt'})
        self.assertEqual(self.verb('searchCoverage')['removed'], 0)

    def test_a_folder_that_cannot_be_listed_says_nothing_about_what_is_in_it(self):
        write(self.one, 'away/a.txt', 'still here')
        write(self.one, 'b.txt', 'also here')
        task, _view = self.searchable()
        (self.one / 'away').chmod(0)
        self.addCleanup((self.one / 'away').chmod, 0o700)
        self.rerun(task)
        self.assertEqual(len({row['path'] for row in self.places()}), 2)

    def test_a_revoked_run_writes_nothing_more(self):
        write(self.one, 'a.txt', 'words')
        task = self.verb('create', spec=SEARCH_TASK)
        run_id = self.verb('run', taskId=task['id'])['runId']
        with vault_store(self.place()) as store:
            run_items(store, run_id, lambda: False, lambda **_: None, revoked=lambda: True)
        self.assertEqual(self.verb('status', runId=run_id)['state'], 'paused')
        self.assertEqual(self.places(), [])

    def test_a_sample_stores_nothing_and_measures(self):
        write(self.one, 'a.txt', 'words')
        task = self.verb('create', spec=SEARCH_TASK)
        view = self.verb('sample', taskId=task['id'])
        self.work(view['runId'])
        self.assertEqual(self.places(), [])
        self.assertEqual(self.verb('searchCoverage')['total']['embedded'], 0)
        self.assertEqual(self.verb('sampleResults', runId=view['runId'])['items'][0]['state'], 'done')
        with indexes.using(VAULT):
            self.assertEqual(list(ledger.measures('multiwell/embedding')), ['text'])


class MeasureTests(SearchBase):
    """The time of an item is all of it, and only the part that grows is scaled from a sample."""

    def timed(self, sample):
        write(self.one, 'long.txt', '\n\n'.join(' '.join(f'word{n}x{i}' for i in range(200)) for n in range(64)))
        task = self.verb('create', spec=SEARCH_TASK)
        run_id = (self.verb('sample', taskId=task['id']) if sample else self.verb('run', taskId=task['id']))['runId']
        real = task_embedding.pieces_of

        @contextmanager
        def slowly(*args):
            time.sleep(.2)      # what a PDF's text, a conversion or a probe costs before any place exists
            with real(*args) as pieces:
                self.pieces = len(pieces)
                yield pieces
        with mock.patch.object(task_embedding, 'pieces_of', slowly):
            self.work(run_id)
        with indexes.using(VAULT):
            return ledger.measures('multiwell/embedding')['text'][-1]

    def test_preparing_an_item_counts(self):
        self.assertGreaterEqual(self.timed(False), .2)

    def test_a_sample_counts_preparing_once_and_scales_the_rest(self):
        seconds = self.timed(True)
        self.assertGreater(self.pieces, task_embedding.SAMPLE_PLACES)
        self.assertGreaterEqual(seconds, .2)
        self.assertLess(seconds, .2 * self.pieces / task_embedding.SAMPLE_PLACES + .2, 'getting ready is not multiplied')

    def test_the_plan_says_what_the_range_is(self):
        self.assertIn('rough', self.verb('searchPlan')['time']['basis'])


class DeadlineTests(SearchBase):
    def test_one_budget_for_a_whole_file(self):
        write(self.one, 'paper.pdf', text_pdf(*[None] * 20))
        store, identity = self.identity(f'{ONE}/paper.pdf')
        budgets = []
        real = pdf_pages._Run

        def watched(space, tools, deadline, cancelled):
            budgets.append(deadline)
            return real(space, tools, deadline, cancelled)
        with mock.patch.object(pdf_pages, '_Run', watched), task_input.open_pdf(store, identity) as pages:
            pages.picture(1)
            pages.picture(9)
            pages.end = time.monotonic() - 1
            with self.assertRaises(pdf_pages.SourceRefused) as stopped:
                pages.picture(17)
        self.assertEqual(stopped.exception.reason, 'timeout')
        self.assertEqual(len(budgets), 3)
        self.assertTrue(budgets[0] > budgets[1] > budgets[2], 'each call gets what is left, not a new allowance')


class IdentityTests(SearchBase):
    def other_model(self):
        with indexes.using(VAULT), database() as db:
            db.execute('UPDATE metadata SET value=? WHERE key=?', (json.dumps(embedding_space.embedding_identity() | {'revision': 'older'}), embedding_space.PLACES_KEY))

    def test_a_different_model_or_revision_is_detected_and_nothing_mixes(self):
        write(self.one, 'a.txt', 'words')
        task, _view = self.searchable()
        write(self.one, 'b.txt', 'more words')
        self.other_model()
        plan = self.verb('searchPlan')
        self.assertTrue(plan['rebuild']['needed'])
        self.assertEqual(plan['blocked'], task_embedding.NEEDS_REBUILD)
        with self.assertRaises(TaskError):
            self.verb('makeSearchable')
        run = self.verb('run', taskId=task['id'])
        view = self.work(run['runId'])
        self.assertEqual((view['state'], view['reason']), ('refused', task_embedding.NEEDS_REBUILD))
        self.assertEqual({row['path'] for row in self.places()}, {f'{ONE}/a.txt'})
        found = self.find('words')
        self.assertEqual(found['hits'], [])
        self.assertEqual(found['vaults'][0]['rebuild'], True)

    def test_a_rebuild_is_asked_for_and_says_what_it_costs(self):
        write(self.one, 'a.txt', 'words')
        task, _view = self.searchable()
        self.other_model()
        cost = self.verb('searchPlan')['rebuild']
        self.assertEqual(cost['vectors'], 1)
        self.assertIn('not kept in the record', cost['cost'])
        asked = self.verb('askRebuild')
        self.assertEqual((asked['needed'], asked['items'], asked['vectors']), (True, 1, 1))
        self.verb('rebuildIndex', nonce=asked['nonce'])
        self.assertEqual(self.places(), [])
        self.assertIsNone(self.verb('searchPlan')['blocked'])
        self.assertEqual(self.work(self.verb('run', taskId=task['id'])['runId'])['state'], 'finished')
        self.assertEqual(len(self.places()), 1)

    def test_no_rebuild_beside_a_running_job(self):
        asked = self.verb('askRebuild')
        self.manager.is_busy = True
        with self.assertRaises(TaskError):
            self.verb('askRebuild')
        with self.assertRaises(TaskError):
            self.verb('rebuildIndex', nonce=asked['nonce'])

    def test_a_rebuild_needs_the_yes_to_this_index_as_it_stood(self):
        write(self.one, 'a.txt', 'words')
        task, _view = self.searchable()
        for wrong in ('', 'f' * 64, None, 7):
            with self.assertRaises(TaskError):
                self.verb('rebuildIndex', nonce=wrong)
        with self.assertRaises(TaskError):
            self.verb('rebuildIndex')
        asked = self.verb('askRebuild')
        self.assertEqual(asked['needed'], False, 'a healthy index says so')
        write(self.one, 'b.txt', 'more words')
        self.rerun(task)
        with self.assertRaises(TaskError):
            self.verb('rebuildIndex', nonce=asked['nonce'])
        self.assertEqual(len(self.places()), 2)
        asked = self.verb('askRebuild')
        self.verb('rebuildIndex', nonce=asked['nonce'])
        with self.assertRaises(TaskError):
            self.verb('rebuildIndex', nonce=asked['nonce'])

    def test_a_yes_does_not_cover_a_partial_batch_stored_after_the_question(self):
        write(self.one, 'a.txt', 'words')
        self.searchable()
        asked = self.verb('askRebuild')
        space = embedding_space.space_for().id
        with indexes.using(VAULT):
            index_places.put(space, f'{ONE}/b.txt', 'unfinished', 'text', [{'place': 'passage-1', 'view': 'text', 'input': 'i', 'vector': fake_vector('x').tobytes()}])
        with self.assertRaises(TaskError):
            self.verb('rebuildIndex', nonce=asked['nonce'])
        self.assertEqual(len(self.places()), 2)

    def test_a_rebuild_leaves_a_migrated_catalogue_exactly_as_it_was(self):
        source = write(self.one, 'old.mp3', b'old audio')
        vector = fake_vector('lantern passage').tobytes()
        write(self.one, 'a.txt', 'words')
        self.searchable()
        with indexes.using(VAULT), database() as db:
            db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,source_name,has_audio,media_kind,status,index_version) VALUES('r1','Talk',?,'abc',10,0,'t',1,'audio','indexed',3)", (str(source),))
            db.execute('INSERT INTO passages VALUES(?,?,?,?,?,?,?,?)', ('p1', 'r1', 1.0, 2.0, 'lantern passage', None, vector, None))
            db.execute('INSERT OR REPLACE INTO metadata VALUES(?,?)', (embedding_space.KEY, json.dumps(embedding_space.embedding_identity(), sort_keys=True)))
            before = [dict(row) for row in db.execute('SELECT * FROM recordings')], [dict(row) for row in db.execute('SELECT * FROM passages')], db.execute('SELECT value FROM metadata WHERE key=?', (embedding_space.KEY,)).fetchone()
        self.rebuild()
        with indexes.using(VAULT), database() as db:
            after = [dict(row) for row in db.execute('SELECT * FROM recordings')], [dict(row) for row in db.execute('SELECT * FROM passages')], db.execute('SELECT value FROM metadata WHERE key=?', (embedding_space.KEY,)).fetchone()
        self.assertEqual(after, before)
        self.assertEqual(self.find('lantern passage')['hits'][0]['id'], 'p1')

    def test_each_space_is_kept_separate(self):
        write(self.one, 'a.txt', 'words')
        self.searchable()
        with indexes.using(VAULT), database() as db:
            db.execute("UPDATE index_places SET space='another'")
            db.execute("UPDATE index_items SET space='another'")
        self.assertEqual(self.find('words')['hits'], [])
        self.assertEqual(self.verb('searchCoverage')['total']['embedded'], 0)

    def test_settings_for_another_computer_do_not_move_this_work(self):
        write(self.one, 'a.txt', 'words')
        with mock.patch.object(desktop_inference, 'encode', side_effect=AssertionError('followed Settings')), \
                mock.patch.object(desktop_inference, 'destination', side_effect=AssertionError('followed Settings')):
            _task, view = self.searchable()
            self.assertEqual(view['done'], 1)
            self.assertTrue(self.find('words')['hits'])
        plan = self.verb('searchPlan')
        self.assertEqual((plan['runs'], plan['leaves']), ('this-mac', False))


class PlanTests(SearchBase):
    def test_the_plan_states_download_time_and_place_and_writes_nothing(self):
        write(self.one, 'a.txt', 'words')
        write(self.one, 'b.png', picture())
        self.model_state |= {'status': 'absent'}
        before = sorted(str(p) for p in self.record.rglob('*'))
        plan = self.verb('searchPlan')
        self.assertEqual(sorted(str(p) for p in self.record.rglob('*')), before)
        self.assertEqual(plan['items'], 2)
        self.assertEqual(plan['toDo'], {'text': 1, 'image': 1})
        self.assertEqual(plan['model']['downloadBytes'], 1525810123)
        self.assertEqual(plan['time']['measured'], False)
        self.assertEqual((plan['runs'], plan['leaves']), ('this-mac', False))
        self.assertEqual(plan['blocked'], 'Download Recording search first.')
        self.model_state |= {'status': 'ready'}
        self.assertEqual(self.verb('searchPlan')['model']['downloadBytes'], 0)

    def test_time_is_a_range_only_from_what_was_measured_here(self):
        write(self.one, 'a.txt', 'words')
        with indexes.using(VAULT):
            ledger.measure('multiwell/embedding', 'text', 2.0)
            ledger.measure('multiwell/embedding', 'text', 3.0)
        time = self.verb('searchPlan')['time']
        self.assertEqual((time['measured'], time['low_seconds'], time['high_seconds']), (True, 2, 3))

    def test_blocked_states_stop_start_with_a_plain_reason(self):
        self.model_state |= {'status': 'absent'}
        with self.assertRaisesRegex(TaskError, 'Download Recording search first'):
            self.verb('makeSearchable')
        self.model_state |= {'status': 'downloading'}
        with self.assertRaisesRegex(TaskError, 'still downloading'):
            self.verb('makeSearchable')
        self.model_state |= {'status': 'ready', 'packages_ready': False}
        with self.assertRaisesRegex(TaskError, 'parts are missing'):
            self.verb('makeSearchable')
        self.model_state |= {'packages_ready': True}
        self.manager.is_busy = True
        # Ticket 06: a busy worker is the one gate that is waited behind, not refused.
        self.assertEqual(self.verb('makeSearchable')['state'], 'queued')
        self.assertEqual(self.manager.started, [])

    def test_starting_again_carries_on_with_the_same_task_and_run(self):
        write(self.one, 'a.txt', 'words')
        first = self.verb('makeSearchable')
        second = self.verb('makeSearchable')
        self.assertEqual(len(self.verb('list')), 1)
        self.assertEqual(first['runId'], second['runId'])
        self.assertEqual(len(ledger_rows(self)), 1)

    def test_the_model_running_late_waits_and_keeps_the_plan(self):
        write(self.one, 'a.txt', 'words')
        task = self.verb('create', spec=SEARCH_TASK)
        self.model_state |= {'status': 'absent'}
        view = self.verb('run', taskId=task['id'])
        self.assertEqual(view['state'], 'waiting')
        self.assertEqual(self.manager.started, [])


def ledger_rows(case):
    with indexes.using(VAULT):
        return ledger.runs()


class FindTests(SearchBase):
    def test_one_query_finds_words_and_pictures_with_vault_kind_and_place(self):
        write(self.one, 'paper.pdf', text_pdf('nothing here about it', 'the harbour lantern burned all night long'))
        write(self.one, 'photo.png', picture())
        self.searchable()
        found = self.find('harbour lantern', limit=8)
        best = found['hits'][0]
        self.assertEqual((best['vault_id'], best['kind'], best['place'], best['path']), (VAULT, 'pdf', {'page': 2, 'passage': 1}, f'{ONE}/paper.pdf'))
        self.assertIn('picture', {hit['view'] for hit in found['hits']}, 'a picture can be found by words')
        self.assertTrue(all('vault_id' in hit for hit in found['hits']))
        self.assertEqual(found['vaults'][0]['kinds']['pdf']['items'], 1)

    def test_a_picture_finds_itself(self):
        data = picture('crimson')
        write(self.one, 'photo.png', data)
        write(self.one, 'other.png', picture('olive'))
        self.searchable()
        jpeg = task_embedding.image_jpeg(data, max_edge=1536)
        self.assertEqual(self.find(picture=jpeg)['hits'][0]['path'], f'{ONE}/photo.png')

    def test_several_chosen_vaults_each_named(self):
        write(self.one, 'a.txt', 'lantern in the first vault')
        second = write(self.two, 'b.txt', 'lantern in the second vault')
        task = self.verb('create', spec=SEARCH_TASK | {'scope': {'type': 'folder', 'path': ONE}})
        self.work(self.verb('run', taskId=task['id'])['runId'])
        indexes.open(OTHER_VAULT)
        self.addCleanup(indexes.close, OTHER_VAULT)
        seen = second.stat()
        with indexes.using(OTHER_VAULT), database() as db:
            db.execute('INSERT INTO index_items VALUES(?,?,?,?,?,?,?,?,?)', (embedding_space.space_for().id, f'{TWO}/b.txt', 'text', 'f', 's', seen.st_size, seen.st_mtime, 1, 'now'))
        with indexes.using(OTHER_VAULT):
            index_places.put(embedding_space.space_for().id, f'{TWO}/b.txt', 's', 'text', [{
                'place': 'passage-1', 'view': 'text', 'input': 'i', 'text': 'lantern in the second vault', 'passage': 1,
                'vector': fake_vector('title: b | text: lantern in the second vault').tobytes()}])
        found = self.find('lantern', vaults=(VAULT, OTHER_VAULT))
        self.assertEqual({hit['vault_id'] for hit in found['hits']}, {VAULT, OTHER_VAULT})
        self.assertEqual([hit['vault_id'] for hit in self.find('lantern', vaults=(OTHER_VAULT,))['hits']], [OTHER_VAULT])
        self.assertEqual(self.embedder.seen.count('lantern'), 2, 'each search embeds its query once, however many vaults it covers')

    def test_a_vault_that_is_not_open_refuses_the_query(self):
        with self.assertRaises(VaultNotOpen):
            self.find('anything', vaults=(VAULT, OTHER_VAULT))

    def test_one_page_found_in_words_and_as_a_picture_is_one_result_with_both_scores(self):
        write(self.one, 'deck.pdf', text_pdf('words on this page about the harbour', None))
        self.searchable()
        place = embedding_space.space_for().id
        path = f'{ONE}/deck.pdf'
        with indexes.using(VAULT):
            index_places.put(place, path, index_places.item(place, path)['signature'], 'pdf', [{
                'place': 'page-1/picture', 'view': 'picture', 'input': 'made', 'page': 1, 'vector': fake_vector('harbour').tobytes()}])
        hits = self.find('harbour')['hits']
        self.assertEqual(len([hit for hit in hits if hit['place'].get('page') == 1]), 1)
        self.assertEqual(hits[0]['views'], ['text', 'picture'])
        self.assertEqual(hits[0]['score'], round(2 / 61, 5))
        self.assertIn('harbour', hits[0]['text'])

    def test_a_catalogue_passage_with_two_vectors_comes_back_once(self):
        source = write(self.one, 'talk.mp4', b'old video')
        words, seen = fake_vector('lantern passage').tobytes(), fake_vector('lantern').tobytes()
        with indexes.using(VAULT), database() as db:
            db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,source_name,has_audio,media_kind,status,index_version) VALUES('r1','Talk',?,'abc',10,1,'t',1,'video','indexed',3)", (str(source),))
            db.execute('INSERT INTO passages VALUES(?,?,?,?,?,?,?,?)', ('p1', 'r1', 1.0, 2.0, 'lantern passage', '/frame', words, seen))
            db.execute('INSERT OR REPLACE INTO metadata VALUES(?,?)', (embedding_space.KEY, json.dumps(embedding_space.embedding_identity(), sort_keys=True)))
        hits = self.find('lantern passage')['hits']
        self.assertEqual([hit['id'] for hit in hits], ['p1'])
        self.assertEqual((hits[0]['views'], hits[0]['score']), (['text', 'picture'], round(2 / 61, 5)))

    def test_kinds_narrow_a_search(self):
        write(self.one, 'a.txt', 'lantern words')
        write(self.one, 'b.pdf', text_pdf('a lantern on a page of the book'))
        self.searchable()
        self.assertEqual({hit['kind'] for hit in self.find('lantern', kinds=['pdf'])['hits']}, {'pdf'})

    def test_nothing_embedded_loads_no_model(self):
        self.assertEqual(self.find('anything')['hits'], [])
        self.assertEqual(self.embedder.seen, [])

    def test_a_catalogues_passages_in_the_index_are_found_too_and_only_once(self):
        vector = fake_vector('lantern passage').tobytes()
        source = write(self.one, 'a.mp3', b'old audio')
        with indexes.using(VAULT), database() as db:
            db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,source_name,has_audio,media_kind,status,index_version) VALUES('r1','Talk',?,'abc',10,0,'t',1,'audio','indexed',3)", (str(source),))
            db.execute('INSERT INTO passages VALUES(?,?,?,?,?,?,?,?)', ('p1', 'r1', 1.0, 2.0, 'lantern passage', None, vector, None))
            db.execute('INSERT OR REPLACE INTO metadata VALUES(?,?)', (embedding_space.KEY, json.dumps(embedding_space.embedding_identity(), sort_keys=True)))
        hit = self.find('lantern passage')['hits'][0]
        self.assertEqual((hit['vault_id'], hit['kind'], hit['place'], hit['id']), (VAULT, 'audio', {'start': 1.0, 'end': 2.0}, 'p1'))
        self.assertIn(f'?vault={VAULT}', hit['media_url'])
        with indexes.using(VAULT), database() as db:
            db.execute('INSERT INTO index_items VALUES(?,?,?,?,?,?,?,?,?)', (embedding_space.space_for().id, 'x/a.mp3', 'audio', 'abc', 's', 1, 1, 0, 'now'))
        self.assertEqual(self.find('lantern passage')['hits'], [])


class ReachTests(SearchBase):
    """What a person can no longer reach never comes back, whatever the index still holds."""

    def setUp(self):
        super().setUp()
        self.kept = write(self.one, 'kept.txt', 'lantern kept here')
        write(self.two, 'other.txt', 'lantern in the other folder')
        self.searchable()

    def paths(self, **kwargs):
        return {hit['path'] for hit in self.find('lantern', **kwargs)['hits']}

    def test_a_folder_taken_out_of_the_vault_stops_being_found_at_once(self):
        narrowed = replace(self.place(), folders=self.place().folders[:1])
        self.assertEqual({hit['path'] for hit in find_places([narrowed], 'lantern')['hits']}, {f'{ONE}/kept.txt'})
        self.assertNotIn('other', json.dumps(find_places([narrowed], 'lantern')))

    def test_a_deleted_moved_or_changed_file_does_not_come_back(self):
        self.kept.unlink()
        found = self.find('lantern')
        self.assertEqual({hit['path'] for hit in found['hits']}, {f'{TWO}/other.txt'})
        self.assertEqual(found['vaults'][0]['dropped'], 1)
        write(self.two, 'other.txt', 'lantern, now edited')
        self.assertEqual(self.paths(), set())

    def test_a_query_that_spans_a_close_returns_nothing(self):
        real = index_places.fuse

        def closing(*args):
            indexes.close(VAULT)
            return real(*args)
        self.addCleanup(indexes.open, VAULT)
        with mock.patch.object(index_places, 'fuse', closing):
            found = self.find('lantern')
        self.assertEqual(found['hits'], [])
        self.assertEqual(found['vaults'][0]['searched'], False)

    def test_a_query_that_spans_a_close_and_a_reopening_returns_nothing(self):
        real = index_places.fuse

        def again(*args):
            indexes.close(VAULT)
            indexes.open(VAULT)
            return real(*args)
        with mock.patch.object(index_places, 'fuse', again):
            self.assertEqual(self.find('lantern')['hits'], [])

    def test_a_fence_during_a_query_returns_nothing(self):
        from rag_worker import task_runner
        self.addCleanup(task_runner._fences.pop, VAULT, None)
        real = index_places.fuse

        def fenced(*args):
            task_runner._fences[VAULT] = 5
            return real(*args)
        with mock.patch.object(index_places, 'fuse', fenced):
            self.assertEqual(self.find('lantern')['hits'], [])

    def test_only_the_page_of_results_is_checked(self):
        for number in range(30):
            write(self.one, f'pile/{number}.txt', f'lantern number {number}')
        self.searchable()
        looks = []
        real = task_embedding.still_reachable
        with mock.patch('rag_worker.task_runner.still_reachable', lambda *args: looks.append(1) or real(*args)):
            self.assertEqual(len(self.find('lantern', limit=3)['hits']), 3)
        self.assertEqual(len(looks), 3)

    def test_a_catalogue_source_held_in_this_vaults_own_index_counts_and_no_other_vaults_does(self):
        vector = fake_vector('lantern passage').tobytes()
        indexes.open(OTHER_VAULT)
        self.addCleanup(indexes.close, OTHER_VAULT)
        with indexes.using(VAULT):
            own = index_root() / 'imports' / 'own.mp3'
        with indexes.using(OTHER_VAULT):
            other = index_root() / 'imports' / 'other.mp3'
        outside = self.base_path / 'outside.mp3'
        outside.write_bytes(b'old audio')
        for path in (own, other):
            path.parent.mkdir()
            path.write_bytes(b'old audio')
        through = own.parent / 'through.mp3'
        through.symlink_to(outside)
        with indexes.using(VAULT), database() as db:
            for name, path in (('own', own), ('other', other), ('link', through)):
                db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,source_name,has_audio,media_kind,status,index_version,size_bytes) VALUES(?,'Talk',?,?,10,0,'t',1,'audio','indexed',3,9)", (name, str(path), name))
                db.execute('INSERT INTO passages VALUES(?,?,?,?,?,?,?,?)', (f'p-{name}', name, 1.0, 2.0, 'lantern passage', None, vector, None))
            db.execute('INSERT OR REPLACE INTO metadata VALUES(?,?)', (embedding_space.KEY, json.dumps(embedding_space.embedding_identity(), sort_keys=True)))
        self.assertEqual([hit['id'] for hit in self.find('lantern passage')['hits'] if hit['path'] is None], ['p-own'])

    def test_a_catalogue_source_must_be_in_the_vault_and_still_there(self):
        vector = fake_vector('lantern passage').tobytes()
        inside = write(self.one, 'old.mp3', b'old audio')
        with indexes.using(VAULT), database() as db:
            for name, path in (('in', inside), ('out', '/nowhere/old.mp3')):
                db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,source_name,has_audio,media_kind,status,index_version,size_bytes) VALUES(?,'Talk',?,?,10,0,'t',1,'audio','indexed',3,9)", (name, str(path), name))
                db.execute('INSERT INTO passages VALUES(?,?,?,?,?,?,?,?)', (f'p-{name}', name, 1.0, 2.0, 'lantern passage', None, vector, None))
            db.execute('INSERT OR REPLACE INTO metadata VALUES(?,?)', (embedding_space.KEY, json.dumps(embedding_space.embedding_identity(), sort_keys=True)))
        self.assertEqual([hit['id'] for hit in self.find('lantern passage')['hits'] if hit['path'] is None], ['p-in'])
        self.assertTrue(all('_source' not in hit for hit in self.find('lantern passage')['hits']))
        write(self.one, 'old.mp3', b'different length now')
        self.assertEqual([hit['id'] for hit in self.find('lantern passage')['hits'] if hit['path'] is None], [])


class CoverageTests(SearchBase):
    def test_coverage_by_kind(self):
        write(self.one, 'a.txt', 'words')
        write(self.one, 'b.txt', 'more words')
        write(self.one, 'c.pdf', text_pdf('a page of perfectly readable words'))
        write(self.one, 'd.mp3', b'ID3 audio')
        task = self.verb('create', spec=SEARCH_TASK | {'scope': {'type': 'kind', 'kinds': ['pdf']}})
        self.work(self.verb('run', taskId=task['id'])['runId'])
        found = self.verb('searchCoverage')
        self.assertEqual(found['kinds']['pdf'], {'items': 1, 'embedded': 1, 'changed': 0, 'waiting': 0, 'places': 1, 'words': 1})
        self.assertEqual(found['kinds']['text']['waiting'], 2)
        self.assertEqual(found['total']['items'], 4)
        self.assertTrue(found['compatible'])

    def test_a_walk_outside_the_control_lock_ends_when_access_changes(self):
        from functools import partial
        from rag_worker import task_run_control, task_runner
        write(self.one, 'a.txt', 'words')
        self.addCleanup(task_runner._fences.pop, VAULT, None)
        with vault_store(self.place()) as store:
            place = self.place()
            runs = task_run_control.TaskRuns(place, store, self.manager, partial(task_runner._watch, place))
            self.assertEqual(runs.searchCoverage()['total']['items'], 1)
            task_runner._fences[VAULT] = 1
            with self.assertRaises(TaskError):
                runs.searchCoverage()
            with self.assertRaises(TaskError):
                runs.searchPlan()


class RouteTests(SearchBase):
    def post(self, **body):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from rag_worker import browse_api
        app = FastAPI()
        app.include_router(browse_api.control)
        place = self.place()
        vault = {'vaultId': place.vault_id, 'epoch': place.epoch, 'record': place.record, 'folders': list(place.folders)}
        with mock.patch.object(browse_api, 'CONTROL', 'made-up-control'):
            return TestClient(app).post('/api/browse-control/find', json={'vaults': [vault]} | body, headers={browse_api.CONTROL_HEADER: 'made-up-control'})

    def test_words_and_a_picture_reach_the_same_search(self):
        data = picture()
        write(self.one, 'photo.png', data)
        write(self.one, 'a.txt', 'lantern words')
        self.searchable()
        words = self.post(query='lantern')
        self.assertEqual(words.status_code, 200, words.text)
        self.assertEqual(words.json()['hits'][0]['path'], f'{ONE}/a.txt')
        jpeg = task_embedding.image_jpeg(data, max_edge=1536)
        seen = self.post(picture=base64.b64encode(jpeg).decode())
        self.assertEqual(seen.json()['hits'][0]['path'], f'{ONE}/photo.png')

    def test_what_is_not_a_picture_or_a_query_is_refused_plainly(self):
        bad = self.post(picture=base64.b64encode(b'not a picture').decode())
        self.assertEqual((bad.status_code, bad.json()['detail']), (422, 'This picture could not be read.'))
        self.assertEqual(self.post().status_code, 422)
        self.assertEqual(self.post(query='x', picture='eA==').status_code, 422)

    def test_file_names_search_two_real_vaults_with_no_indexed_items(self):
        from rag_worker import task_runner, vault_index
        from rag_worker.vault_record import RecordStore

        write(self.one, 'Canal.jpg')
        write(self.one, 'titles.sqlite', 'Canal')
        write(self.one, 'draft.txt', 'Canal inside the file')
        other = self.base_path / 'other-originals'
        other_record = self.base_path / 'other-records'
        write(other, 'Street-CANAL.txt')
        other_record.mkdir()
        outside = self.base_path / 'outside'
        write(outside, 'Canal-private.txt')
        (self.one / 'linked').symlink_to(outside)
        (self.one / 'Canal-private.txt').symlink_to(outside / 'Canal-private.txt')
        indexes.open(OTHER_VAULT)
        self.addCleanup(indexes.close, OTHER_VAULT)

        def where(path, **extra):
            found = path.stat()
            return dict(path=str(path), device=str(found.st_dev), inode=str(found.st_ino), **extra)

        first = self.place()
        vaults = [{'vaultId': VAULT, 'epoch': first.epoch, 'record': first.record, 'folders': list(first.folders)},
                  {'vaultId': OTHER_VAULT, 'epoch': 1, 'record': where(other_record), 'folders': [where(other, id=ONE)]}]

        with (mock.patch.object(RecordStore, '_original', side_effect=AssertionError('opened original')),
              mock.patch.object(RecordStore, 'rebuild', side_effect=AssertionError('records')),
              mock.patch.object(vault_index, 'database', side_effect=AssertionError('index'))):
            answer = self.post(method='names', query='canal', vaults=vaults)
            self.assertEqual(answer.status_code, 200, answer.text)
            seen = answer.json()
            self.assertEqual({(hit['vault_id'], hit['name']) for hit in seen['hits']},
                             {(VAULT, 'Canal.jpg'), (OTHER_VAULT, 'Street-CANAL.txt')})
            self.assertTrue(all(row['searched'] for row in seen['vaults']))
            self.assertFalse(self.embedder.seen)

            limited = self.post(method='names', query='canal', vaults=vaults, kinds=['image'], limit=1).json()
            self.assertEqual([(hit['vault_id'], hit['kind']) for hit in limited['hits']], [(VAULT, 'image')])

            first_page = self.post(method='names', query='canal', vaults=vaults, limit=1).json()
            self.assertEqual(len(first_page['hits']), 1)
            self.assertEqual(sum(line['names']['matched'] for line in first_page['vaults']), 2)

            with mock.patch.object(vault_index, 'NAME_LIST_LIMIT', 1):
                limited = self.post(method='names', query='canal', vaults=vaults, limit=1).json()
            self.assertEqual(len(limited['hits']), 1)
            self.assertTrue(limited['vaults'][0]['names']['incomplete'])

            originals = RecordStore.originals
            def released(store, **kwargs):
                for original in originals(store, **kwargs):
                    yield original
                    if store.root == other_record:
                        task_runner.revoke(self.manager, OTHER_VAULT, 2)
            with mock.patch.dict(task_runner._fences), mock.patch.object(RecordStore, 'originals', released):
                revoked = self.post(method='names', query='canal', vaults=vaults).json()
            self.assertEqual([hit['vault_id'] for hit in revoked['hits']], [VAULT])
            other_line = revoked['vaults'][1]
            self.assertFalse(other_line['searched'])
            self.assertNotIn('names', other_line)

        other.rename(self.base_path / 'disconnected')
        disconnected = self.post(method='names', query='canal', vaults=vaults).json()
        self.assertEqual([hit['vault_id'] for hit in disconnected['hits']], [VAULT])
        self.assertFalse(disconnected['vaults'][1]['searched'])
        self.assertIn('not connected', disconnected['vaults'][1]['message'])
        self.assertEqual(self.post(method='names', picture='eA==').status_code, 422)

    def test_disconnected_file_name_search_stops_the_walk_before_the_next_search(self):
        import httpx
        from fastapi import FastAPI
        from rag_worker import browse_api
        from rag_worker.vault_record import RecordStore

        for i in range(4):
            write(self.one, f'Canal-{i}.txt')
        place = self.place()
        vault = {'vaultId': place.vault_id, 'epoch': place.epoch, 'record': place.record, 'folders': list(place.folders)}
        app = FastAPI()
        app.include_router(browse_api.control)
        originals = RecordStore.originals
        visits, walks = [], []
        release = threading.Event()

        async def search():
            reached = asyncio.Event()
            disconnected = asyncio.Event()
            watching = asyncio.Event()
            loop = asyncio.get_running_loop()

            def held(store, **kwargs):
                attempt = len(walks)
                walks.append(attempt)
                for item in originals(store, **kwargs):
                    visits.append((attempt, item.path))
                    yield item
                    if attempt == 0 and len(visits) == 1:
                        loop.call_soon_threadsafe(reached.set)
                        if not release.wait(5):
                            raise AssertionError('fixture walk was never released')

            async def with_disconnect(scope, receive, send):
                complete = False

                async def inbound():
                    nonlocal complete
                    if not complete:
                        message = await receive()
                        complete = not message.get('more_body', False)
                        return message
                    await disconnected.wait()
                    watching.set()
                    return {'type': 'http.disconnect'}

                await app(scope, inbound, send)

            def client(transport):
                return httpx.AsyncClient(transport=httpx.ASGITransport(app=transport), base_url='http://fixture',
                                         headers={browse_api.CONTROL_HEADER: 'made-up-control'})

            async with client(with_disconnect) as old_client, client(app) as new_client:
                body = {'method': 'names', 'vaults': [vault], 'query': 'canal'}
                route = '/api/browse-control/find'
                with mock.patch.object(RecordStore, 'originals', held):
                    old = asyncio.create_task(old_client.post(route, json=body))
                    try:
                        await asyncio.wait_for(reached.wait(), 2)
                        disconnected.set()
                        newer = asyncio.create_task(new_client.post(route, json=body | {'query': 'canal-3'}))
                        try:
                            await asyncio.wait_for(watching.wait(), .25)
                        except TimeoutError:  # The original route never read the disconnect.
                            pass
                        await asyncio.wait([newer], timeout=.05)
                        self.assertEqual(walks, [0], 'the new request must not start a second walk while the first is held')
                    finally:
                        release.set()
                    return await old, await newer

        with mock.patch.object(browse_api, 'CONTROL', 'made-up-control'):
            old, newer = asyncio.run(search())
        self.assertEqual(old.status_code, 200, old.text)
        self.assertEqual(old.json()['hits'], [])
        self.assertEqual(old.json()['vaults'], [])
        self.assertEqual(sum(attempt == 0 for attempt, _ in visits), 1)
        self.assertEqual(newer.status_code, 200, newer.text)
        self.assertEqual([hit['name'] for hit in newer.json()['hits']], ['Canal-3.txt'])

    def test_a_stalled_file_name_listing_leaves_other_vaults_searchable(self):
        import httpx
        from fastapi import FastAPI
        from rag_worker import browse_api, vault_index
        from rag_worker.vault_record import RecordStore

        write(self.one, 'Canal-held.txt')
        other = self.base_path / 'other-originals'
        other_record = self.base_path / 'other-records'
        write(other, 'Canal-available.txt')
        other_record.mkdir()
        indexes.open(OTHER_VAULT)
        self.addCleanup(indexes.close, OTHER_VAULT)

        def checked(path):
            info = path.stat()
            return dict(path=str(path), device=str(info.st_dev), inode=str(info.st_ino))

        first = self.place()
        vault = dict(vaultId=VAULT, epoch=first.epoch, record=first.record, folders=list(first.folders))
        available = dict(vaultId=OTHER_VAULT, epoch=1, record=checked(other_record),
                         folders=[dict(id=ONE, **checked(other))])
        app = FastAPI()
        app.include_router(browse_api.control)
        originals = RecordStore.originals
        release = threading.Event()
        walks = []

        async def exercise():
            loop = asyncio.get_running_loop()
            stalled = asyncio.Event()
            first_disconnect, waiting_disconnect = asyncio.Event(), asyncio.Event()
            waiting_seen = asyncio.Event()

            def held(store, **kwargs):
                walks.append(store.root)
                if store.root != other_record:
                    loop.call_soon_threadsafe(stalled.set)
                    if not release.wait(5):
                        raise AssertionError('fixture directory was never released')
                yield from originals(store, **kwargs)

            def transport(disconnect, watched=None):
                async def route(scope, receive, send):
                    complete = False

                    async def inbound():
                        nonlocal complete
                        if not complete:
                            message = await receive()
                            complete = not message.get('more_body', False)
                            return message
                        await disconnect.wait()
                        if watched is not None:
                            watched.set()
                        return {'type': 'http.disconnect'}

                    await app(scope, inbound, send)

                return route

            def client(asgi):
                return httpx.AsyncClient(transport=httpx.ASGITransport(app=asgi), base_url='http://fixture',
                                         headers={browse_api.CONTROL_HEADER: 'made-up-control'})

            body = {'method': 'names', 'vaults': [vault], 'query': 'canal'}
            route = '/api/browse-control/find'
            with mock.patch.object(RecordStore, 'originals', held):
                async with (client(transport(first_disconnect)) as old_client,
                            client(transport(waiting_disconnect, waiting_seen)) as waiting_client,
                            client(app) as new_client):
                    old = asyncio.create_task(old_client.post(route, json=body))
                    try:
                        await asyncio.wait_for(stalled.wait(), 2)
                        first_disconnect.set()
                        waiting = asyncio.create_task(waiting_client.post(route, json=body))
                        done, _ = await asyncio.wait([waiting], timeout=.05)
                        self.assertFalse(done, 'the replacement is queued while the first directory read is held')
                        waiting_disconnect.set()
                        await asyncio.wait_for(waiting_seen.wait(), 1)
                        done, _ = await asyncio.wait([waiting], timeout=.25)
                        found = await asyncio.wait_for(new_client.post(route, json=body | {'vaults': [vault, available]}), 1.5)
                        self.assertIn(waiting, done, 'a disconnected request must leave the gate queue promptly')
                        self.assertEqual(waiting.result().json()['vaults'], [])
                        self.assertEqual(found.status_code, 200, found.text)
                        answer = found.json()
                        self.assertEqual([hit['name'] for hit in answer['hits']], ['Canal-available.txt'])
                        self.assertEqual(answer['vaults'][0], {
                            'vault_id': VAULT, 'searched': False, 'message': 'An earlier listing of this vault is still running.',
                        })
                        self.assertTrue(answer['vaults'][1]['searched'])
                        self.assertEqual(walks.count(other_record), 1)
                        self.assertEqual(len(walks), 2, 'the stalled vault was walked only once')
                    finally:
                        release.set()
                        await old

        with (mock.patch.object(browse_api, 'CONTROL', 'made-up-control'),
              mock.patch.object(vault_index, 'NAME_SEARCH_SECONDS', .5)):
            asyncio.run(exercise())

    def test_file_name_page_round_robins_three_vaults_and_keeps_their_counts(self):
        def checked(path):
            info = path.stat()
            return dict(path=str(path), device=str(info.st_dev), inode=str(info.st_ino))

        vaults = []
        for n, count in enumerate([7, 1, 3], 1):
            ident = str(n) * 32
            folder, record = self.base_path / f'sources-{n}', self.base_path / f'record-{n}'
            record.mkdir()
            for i in reversed(range(count)):
                write(folder, f'Canal-{n}-{i}.txt')
            indexes.open(ident)
            self.addCleanup(indexes.close, ident)

            vaults.append(dict(vaultId=ident, epoch=1, record=checked(record), folders=[dict(id=ONE, **checked(folder))]))

        short = self.post(method='names', query='canal', vaults=vaults, limit=4)
        self.assertEqual(short.status_code, 200, short.text)
        found = short.json()
        self.assertEqual([hit['name'] for hit in found['hits']],
                         ['Canal-1-0.txt', 'Canal-2-0.txt', 'Canal-3-0.txt', 'Canal-1-1.txt'])
        self.assertEqual([line['names']['matched'] for line in found['vaults']], [7, 1, 3])
        longer = self.post(method='names', query='canal', vaults=vaults, limit=8).json()
        self.assertEqual(longer['hits'][:4], found['hits'])
        self.assertEqual([hit['name'] for hit in longer['hits'][4:]],
                         ['Canal-3-1.txt', 'Canal-1-2.txt', 'Canal-3-2.txt', 'Canal-1-3.txt'])
        self.assertEqual(longer['vaults'], found['vaults'])

    def test_there_is_no_route_to_places_that_does_not_go_through_main(self):
        from rag_worker.api import app
        self.assertNotIn('/api/find', {route.path for route in app.routes if hasattr(route, 'path')})


class ExactWordsTests(SearchBase):
    """Exact words in records and transcripts: a derived full-text table, found through main's grant like `find`."""

    def words(self, query, place=None, **kwargs):
        return find_words([place or self.place()], query, **kwargs)

    def say(self, path, notes=None, tags=None, **fields):
        """Accepted machine entries, notes and tags in an item's record, written as the app writes them."""
        store, identity = self.identity(path)
        record = store.load(path) or store.create(identity)
        for field, text in fields.items():
            record.add_machine_revision(field, text, model='m', instruction_version=f'v-{text}', input_digest=identity.fingerprint)
        if notes is not None:
            record.set_notes(notes)
        if tags is not None:
            record.set_tags(tags)
        store.save(record)
        return store

    def refresh(self):
        return indexes.replace_record_items(VAULT, self.store())

    def timed(self, rel, cues):
        """An audio item with a timed transcript in this index, as transcription leaves one."""
        path = write(self.one, rel, b'ID3 not really audio')
        fingerprint = hashlib.sha256(path.read_bytes()).hexdigest()
        with indexes.using(VAULT), database() as db:
            db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,source_name,has_audio,media_kind) VALUES('r1','t','/x',?,900,0,'t',1,'audio')", (fingerprint,))
            root = index_root()
        (root / 'transcripts').mkdir(exist_ok=True)
        (root / 'transcripts' / 'r1.json').write_text(json.dumps({'source_sha256': fingerprint, 'engine': 'Imported', 'cues': cues}))
        return f'{ONE}/{rel}'

    @staticmethod
    def marked(hit):
        return [hit['text'][start:end] for start, end in hit['match']['offsets']]

    def test_a_description_and_a_transcript_passage_are_found_each_with_its_anchor(self):
        write(self.one, 'canal.png', picture())
        self.say(f'{ONE}/canal.png', description='A footbridge crosses the canal at dusk.')
        talk = self.timed('talk.mp3', [{'start': 750, 'end': 755, 'text': 'We walked over the Footbridge together.'}])
        self.searchable()
        found = self.words('footbridge')
        by_source = {hit['match']['source']: hit for hit in found['hits']}
        self.assertEqual(set(by_source), {'record:description', 'place'})
        described, spoken = by_source['record:description'], by_source['place']
        self.assertEqual((described['path'], described['kind'], described['place'], described['vault_id']), (f'{ONE}/canal.png', 'image', {}, VAULT))
        self.assertEqual((spoken['path'], spoken['kind'], spoken['place']), (talk, 'audio', {'start': 750.0, 'end': 755.0}))
        self.assertEqual(self.marked(described), ['footbridge'])
        self.assertEqual(self.marked(spoken), ['Footbridge'])
        self.assertTrue(all(not key.startswith('_') for hit in found['hits'] for key in hit))
        self.assertEqual(self.embedder.seen.count('footbridge'), 0, 'exact words embed nothing')

    def test_a_record_transcript_already_in_passages_comes_back_once_with_its_passage(self):
        write(self.one, 'talk.mp3', b'ID3 not really audio')
        self.say(f'{ONE}/talk.mp3', transcript='spoken words about herring in the record')
        self.searchable()
        hits = self.words('herring')['hits']
        self.assertEqual([(hit['match']['source'], hit['place']) for hit in hits], [('place', {'passage': 1})])

    def test_a_deduplicated_transcript_leaves_room_for_the_next_ranked_hit(self):
        write(self.one, 'a-talk.mp3', b'ID3 not really audio')
        self.say(f'{ONE}/a-talk.mp3', transcript='herring')
        write(self.one, 'z-notes.txt', 'a herring near the harbour wall')
        self.searchable()

        hits = self.words('herring', limit=2)['hits']
        self.assertEqual([(hit['path'], hit['match']['source']) for hit in hits],
                         [(f'{ONE}/a-talk.mp3', 'place'), (f'{ONE}/z-notes.txt', 'place')])

    def test_a_long_text_comes_back_as_a_window_around_the_words(self):
        write(self.one, 'a.txt', 'words')
        self.say(f'{ONE}/a.txt', notes=('filler ' * 150) + 'the harbour lantern ' + ('more ' * 150))
        self.refresh()
        hit = self.words('lantern')['hits'][0]
        self.assertLessEqual(len(hit['text']), exact_text.WINDOW)
        self.assertEqual(self.marked(hit), ['lantern'])

    def test_query_characters_neither_error_nor_widen_the_search(self):
        write(self.one, 'a.txt', 'the harbour lantern burned')
        write(self.one, 'b.txt', 'lanterns everywhere near the herring')
        write(self.one, 'c.txt', 'quote " star * colon : NEAR ( brackets )')
        self.searchable()
        self.assertEqual({hit['path'] for hit in self.words('lantern')['hits']}, {f'{ONE}/a.txt'})
        plain = lambda query: {hit['path'] for hit in self.words(' '.join(re.findall(r'[^\W_]+', query)))['hits']} if re.search(r'[^\W_]', query) else set()
        for query in ('"lantern', 'lantern"', 'lantern*', '"lantern*"', 'lantern OR herring', 'NEAR(lantern herring)', 'NEAR(lantern, 5)', 'text:lantern',
                      '{text}: lantern', '(lantern)', 'lantern AND (herring', '^lantern', '-herring', 'lantern NOT harbour', 'l"a"ntern', '"', '*', ':', '(', ')', 'NEAR'):
            with self.subTest(query=query):
                self.assertLessEqual({hit['path'] for hit in self.words(query)['hits']}, plain(query), 'nothing typed reaches more than its plain words')
        self.assertEqual({hit['path'] for hit in self.words('lantern*')['hits']}, {f'{ONE}/a.txt'}, 'a star is not a prefix')
        self.assertEqual(self.words('lantern OR herring')['hits'], [], 'OR is a word to find, not a way to widen')
        nothing = self.words('" * : ( )')
        self.assertEqual((nothing['hits'], nothing['terms'], nothing['vaults'][0]['message']), ([], [], exact_text.NO_WORDS))
        self.assertEqual(exact_text.expression(['a"b', 'NEAR(']), '"a""b" "NEAR("')

    def test_changed_records_refresh_the_table_and_the_record_wins_meanwhile(self):
        write(self.one, 'a.txt', 'words')
        self.say(f'{ONE}/a.txt', notes='first note about herring')
        self.refresh()
        self.assertEqual([hit['match']['source'] for hit in self.words('herring')['hits']], ['note'])
        self.say(f'{ONE}/a.txt', notes='now about mackerel')
        with mock.patch.object(indexes, 'sync_records', lambda *args: 0):     # the index not told, by any way
            before = self.words('herring')
        self.assertEqual(before['hits'], [], 'the record says otherwise now, so the old words do not come back')
        self.assertEqual(before['vaults'][0]['dropped'], 1)
        self.assertEqual(self.words('herring')['hits'], [])
        self.assertEqual([hit['path'] for hit in self.words('mackerel')['hits']], [f'{ONE}/a.txt'], 'a changed record is read again before a search')
        self.refresh()
        self.assertEqual([hit['path'] for hit in self.words('mackerel')['hits']], [f'{ONE}/a.txt'])

    def test_an_accepted_proposal_is_found_at_once_and_a_rejected_one_is_not(self):
        from test_task_runner import spec
        task = self.verb('create', spec=spec())
        for name, words in (('kept.txt', 'a footbridge over the canal'), ('refused.txt', 'a gondola under the bridge')):
            write(self.one, name, 'words')
            store, identity = self.identity(f'{ONE}/{name}')
            record = store.create(identity)
            record.propose('description', words, model='m', instruction_version='v1', input_digest=identity.fingerprint, task=task['id'])
            store.save(record)
        self.refresh()
        self.assertEqual(self.words('footbridge')['hits'], [], 'a proposal is not accepted content')

        def decide(name, action):
            record = self.store().load(f'{ONE}/{name}')
            self.verb('decideProposal', taskId=task['id'], path=f'{ONE}/{name}', proposalId=record.pending_proposals()[0]['id'], revision=record._base, action=action)
        decide('kept.txt', 'accept')
        decide('refused.txt', 'reject')
        hits = self.words('footbridge')['hits']
        self.assertEqual([(hit['path'], hit['match']['source']) for hit in hits], [(f'{ONE}/kept.txt', 'record:description')])
        self.assertEqual(self.words('gondola')['hits'], [])
        rows = {row['path']: row for row in indexes.record_items(VAULT)}
        self.assertEqual((rows[f'{ONE}/kept.txt']['pending_proposals'], json.loads(rows[f'{ONE}/kept.txt']['machine'])), (0, {'description': 'a footbridge over the canal'}))
        with indexes.using(VAULT), database() as db:
            self.assertTrue(exact_text.is_current(db), 'one item was rewritten, and the table did not need a whole rebuild')

    def test_a_decision_the_index_missed_is_found_by_the_next_search_without_a_run(self):
        from test_task_runner import spec
        import sqlite3
        task = self.verb('create', spec=spec())
        write(self.one, 'kept.txt', 'words')
        store, identity = self.identity(f'{ONE}/kept.txt')
        record = store.create(identity)
        record.propose('description', 'a footbridge over the canal', model='m', instruction_version='v1', input_digest=identity.fingerprint, task=task['id'])
        store.save(record)
        record = self.store().load(f'{ONE}/kept.txt')
        with mock.patch.object(exact_text, 'available', side_effect=sqlite3.OperationalError('database is locked')):
            self.verb('decideProposal', taskId=task['id'], path=f'{ONE}/kept.txt', proposalId=record.pending_proposals()[0]['id'], revision=record._base, action='accept')
        self.assertEqual(self.store().load(f'{ONE}/kept.txt').machine_entry('description')['active']['text'], 'a footbridge over the canal')
        self.assertEqual([hit['match']['source'] for hit in self.words('footbridge')['hits']], ['record:description'])
        self.assertEqual(self.words('footbridge')['vaults'][0]['words']['records'], 1)

    def test_a_full_refresh_never_publishes_a_record_older_than_a_finished_decision(self):
        from test_task_runner import spec
        task = self.verb('create', spec=spec())
        write(self.one, 'kept.txt', 'words')
        store, identity = self.identity(f'{ONE}/kept.txt')
        record = store.create(identity)
        record.propose('description', 'a footbridge over the canal', model='m', instruction_version='v1', input_digest=identity.fingerprint, task=task['id'])
        store.save(record)
        real = store.rebuild_all

        def decided_meanwhile():
            read = real()
            record = self.store().load(f'{ONE}/kept.txt')
            self.verb('decideProposal', taskId=task['id'], path=f'{ONE}/kept.txt', proposalId=record.pending_proposals()[0]['id'], revision=record._base, action='accept')
            return read
        with mock.patch.object(store, 'rebuild_all', decided_meanwhile):
            indexes.replace_record_items(VAULT, store)
        row = indexes.record_items(VAULT)[0]
        self.assertEqual((json.loads(row['machine']), row['pending_proposals']), ({'description': 'a footbridge over the canal'}, 0))
        with indexes.using(VAULT), database() as db:
            self.assertEqual(db.execute('SELECT count(*) FROM exact_text WHERE exact_text MATCH ?', ('"footbridge"',)).fetchone()[0], 1)

    def test_a_replaced_transcript_stops_answering_through_its_old_places(self):
        write(self.one, 'talk.mp3', b'ID3 not really audio, and not the timed one')
        self.say(f'{ONE}/talk.mp3', transcript='old herring transcript')
        talk = self.timed('timed.mp3', [{'start': 1, 'end': 4, 'text': 'timed words about pike'}])
        self.searchable()
        self.assertEqual({(hit['path'], hit['match']['source']) for hit in self.words('herring')['hits'] + self.words('pike')['hits']}, {(f'{ONE}/talk.mp3', 'place'), (talk, 'place')})
        self.say(f'{ONE}/talk.mp3', transcript='new mackerel transcript')
        self.refresh()
        with indexes.using(VAULT):
            transcripts = index_root() / 'transcripts'
        (transcripts / 'r1.json').write_text(json.dumps({'source_sha256': hashlib.sha256((self.one / 'timed.mp3').read_bytes()).hexdigest(), 'engine': 'Imported',
                                                         'cues': [{'start': 1, 'end': 4, 'text': 'timed words about perch'}]}))
        self.assertEqual(self.words('herring')['hits'], [], 'a superseded transcript is not found through its old places')
        self.assertEqual(self.words('pike')['hits'], [])
        self.assertEqual([(hit['path'], hit['match']['source']) for hit in self.words('mackerel')['hits']], [(f'{ONE}/talk.mp3', 'record:transcript')])

    def test_a_retimed_transcript_stops_answering_through_its_old_place(self):
        talk = self.timed('timed.mp3', [{'start': 1, 'end': 4, 'text': 'timed words about herring'}])
        write(self.one, 'talk.mp3', b'ID3 not really audio, and not the timed one')
        self.say(f'{ONE}/talk.mp3', transcript='herring in the first passage')
        self.searchable()
        self.assertEqual(sorted((hit['path'], tuple(sorted(hit['place'].items()))) for hit in self.words('herring')['hits']),
                         [(f'{ONE}/talk.mp3', (('passage', 1),)), (talk, (('end', 4.0), ('start', 1.0)))])
        with indexes.using(VAULT):
            transcripts = index_root() / 'transcripts'
        (transcripts / 'r1.json').write_text(json.dumps({'source_sha256': hashlib.sha256((self.one / 'timed.mp3').read_bytes()).hexdigest(), 'engine': 'Imported',
                                                         'cues': [{'start': 10, 'end': 14, 'text': 'timed words about herring'}]}))
        self.say(f'{ONE}/talk.mp3', transcript='a new first passage\n\n' + 'x' * embedding_pieces.PASSAGE_CHARS + '\n\nherring in the first passage')
        hits = self.words('herring')['hits']
        self.assertEqual([(hit['path'], hit['match']['source']) for hit in hits], [(f'{ONE}/talk.mp3', 'record:transcript')],
                         'the same words at another time or passage are not where the old place points')

    def test_an_original_replaced_with_the_same_size_and_date_is_hashed_again(self):
        write(self.one, 'a.txt', 'four')
        write(self.one, 'b.txt', 'nine')
        task, _view = self.searchable()     # b.txt's bytes are vouched for by its embedding too
        self.say(f'{ONE}/a.txt', notes='a lantern note')
        self.say(f'{ONE}/b.txt', notes='another lantern note')
        self.refresh()
        self.assertEqual(len(self.words('lantern')['hits']), 2)
        for name, other in (('a.txt', b'five'), ('b.txt', b'nein')):
            path = self.one / name
            kept = path.stat()
            spare = self.one / f'.{name}.new'
            spare.write_bytes(other)
            os.utime(spare, ns=(kept.st_atime_ns, kept.st_mtime_ns))
            os.replace(spare, path)     # atomically, as an editor saves: same size, same modified time
            self.assertEqual((path.stat().st_size, path.stat().st_mtime_ns), (kept.st_size, kept.st_mtime_ns))
        found = self.words('lantern')
        self.assertEqual((found['hits'], found['vaults'][0]['dropped']), ([], 2))

    def test_a_record_that_could_not_be_read_keeps_its_words_and_is_read_again(self):
        from rag_worker.vault_record import RecordStore
        write(self.one, 'a.txt', 'words')
        self.say(f'{ONE}/a.txt', description='a lantern on the quay')
        self.refresh()
        real = RecordStore.load
        failing = lambda store, rel: (_ for _ in ()).throw(OSError(5, 'Input/output error')) if rel == f'{ONE}/a.txt' else real(store, rel)
        self.say(f'{ONE}/a.txt', notes='and a note about herring')
        with mock.patch.object(RecordStore, 'load', failing):
            busy = self.words('lantern')
        self.assertEqual(json.loads(indexes.record_items(VAULT)[0]['machine']), {'description': 'a lantern on the quay'}, 'a failed read is not an empty record')
        self.assertTrue(busy['vaults'][0].get('stale'))
        self.assertEqual([hit['match']['source'] for hit in self.words('herring')['hits']], ['note'], 'the next search reads it again')
        self.assertEqual(len(self.words('lantern')['hits']), 1)
        self.say(f'{ONE}/a.txt', notes='now about mackerel')
        reads = __import__('rag_worker.vault_record', fromlist=['_read_at'])
        real_read = reads._read_at
        with mock.patch.object(reads, '_read_at', lambda fd, name: (_ for _ in ()).throw(OSError(5, 'Input/output error')) if name == 'a.txt.md' else real_read(fd, name)):
            self.refresh()      # the whole rewrite, with this one record unreadable
        self.assertEqual((indexes.record_items(VAULT)[0]['notes'], json.loads(indexes.record_items(VAULT)[0]['machine'])),
                         ('and a note about herring', {'description': 'a lantern on the quay'}), 'its rows as they were, not none')
        self.assertEqual([hit['match']['source'] for hit in self.words('mackerel')['hits']], ['note'], 'and the whole rewrite leaves it for the next search too')

    def test_a_bulk_sync_waits_no_longer_than_a_search_may_and_tries_again(self):
        import sqlite3
        from rag_worker.storage import CATALOGUE
        from rag_worker import vault_index
        write(self.one, 'a.txt', 'words')
        self.say(f'{ONE}/a.txt', description='a lantern on the quay')
        with indexes.using(VAULT):
            catalogue = index_root() / CATALOGUE
        holder = sqlite3.connect(catalogue, timeout=1, isolation_level=None)
        self.addCleanup(holder.close)
        holder.execute('BEGIN IMMEDIATE')       # another writer, for longer than a search waits
        with mock.patch.object(vault_index, 'REFRESH_WAIT_MS', 300):
            started = time.monotonic()
            busy = self.words('lantern')
            waited = time.monotonic() - started
        holder.execute('ROLLBACK')
        self.assertLess(waited, 3, 'a search does not wait out the index\'s own 30-second timeout')
        self.assertEqual((busy['hits'], busy['vaults'][0].get('stale')), ([], True))
        self.assertEqual(len(self.words('lantern')['hits']), 1, 'the next search does the rewrite it could not do then')

    def test_a_record_folder_that_cannot_be_listed_leaves_the_search_stale(self):
        write(self.one, 'a.txt', 'words')
        write(self.two, 'b.txt', 'words')
        self.say(f'{ONE}/a.txt', notes='a lantern in the hold')
        self.say(f'{TWO}/b.txt', notes='a lantern on the quay')
        self.refresh()
        self.say(f'{ONE}/a.txt', notes='herring in the hold')
        hidden = (self.record / ONE).stat()
        real_scandir = os.scandir

        def scandir(path):
            if isinstance(path, int):
                opened = os.fstat(path)
                if (opened.st_dev, opened.st_ino) == (hidden.st_dev, hidden.st_ino):
                    raise OSError(5, 'Input/output error')
            return real_scandir(path)

        with mock.patch.object(os, 'scandir', scandir):
            partial = self.words('lantern')
        self.assertEqual([hit['path'] for hit in partial['hits']], [f'{TWO}/b.txt'])
        self.assertEqual((partial['vaults'][0]['searched'], partial['vaults'][0].get('stale')), (True, True))
        self.assertEqual(len(indexes.record_items(VAULT)), 2, 'unseen is not removed')
        recovered = self.words('herring')
        self.assertEqual([hit['path'] for hit in recovered['hits']], [f'{ONE}/a.txt'])
        self.assertFalse(recovered['vaults'][0].get('stale'))

    def test_the_first_sync_is_stale_until_its_unreadable_record_can_be_read(self):
        from rag_worker import vault_record
        write(self.one, 'a.txt', 'words')
        write(self.one, 'b.txt', 'words')
        self.say(f'{ONE}/a.txt', notes='a lantern in the hold')
        self.say(f'{ONE}/b.txt', notes='a lantern on the quay')
        real_read = vault_record._read_at

        def read(fd, name):
            if name == 'a.txt.md':
                raise OSError(5, 'Input/output error')
            return real_read(fd, name)

        with mock.patch.object(vault_record, '_read_at', read):
            partial = self.words('lantern')
        self.assertEqual([hit['path'] for hit in partial['hits']], [f'{ONE}/b.txt'])
        self.assertEqual((partial['vaults'][0]['searched'], partial['vaults'][0].get('stale')), (True, True))
        recovered = self.words('lantern')
        self.assertEqual({hit['path'] for hit in recovered['hits']}, {f'{ONE}/a.txt', f'{ONE}/b.txt'})
        self.assertFalse(recovered['vaults'][0].get('stale'))

    def test_the_first_sync_is_current_when_the_locked_reread_succeeds(self):
        from rag_worker import vault_record
        write(self.one, 'a.txt', 'words')
        self.say(f'{ONE}/a.txt', notes='a lantern in the hold')
        real_read = vault_record._read_at
        attempts = []

        def read(fd, name):
            if name == 'a.txt.md':
                attempts.append(name)
                if len(attempts) == 1:
                    raise OSError(5, 'Transient input/output error')
            return real_read(fd, name)

        with mock.patch.object(vault_record, '_read_at', read):
            found = self.words('lantern')
        self.assertGreaterEqual(len(attempts), 2)
        self.assertEqual([hit['path'] for hit in found['hits']], [f'{ONE}/a.txt'])
        self.assertTrue(found['vaults'][0]['searched'])
        self.assertFalse(found['vaults'][0].get('stale'))

    def test_the_first_search_rewrites_an_index_once_and_then_only_what_changed(self):
        write(self.one, 'a.txt', 'words')
        write(self.one, 'b.txt', 'words')
        self.say(f'{ONE}/a.txt', description='a lantern on the quay')
        self.say(f'{ONE}/b.txt', description='a lantern in the hold')
        whole, one = [], []
        real_whole, real_one = indexes.replace_record_items, indexes.refresh_records
        with mock.patch.object(indexes, 'replace_record_items', lambda *args, **kwargs: whole.append(1) or real_whole(*args, **kwargs)), \
                mock.patch.object(indexes, 'refresh_records', lambda vault, store, records: one.append(list(records)) or real_one(vault, store, records)):
            for _ in range(3):
                self.assertEqual(len(self.words('lantern')['hits']), 2)
            self.say(f'{ONE}/b.txt', notes='herring')
            self.assertEqual(len(self.words('herring')['hits']), 1)
        self.assertEqual(whole, [1], 'an index without record_seen is rewritten once')
        self.assertEqual(one, [[f'{ONE}/b.txt.md']], 'afterwards only the changed record is read')

    def test_a_replaced_original_does_not_bring_back_its_record(self):
        write(self.one, 'a.png', picture())
        write(self.one, 'b.txt', 'four')
        self.say(f'{ONE}/a.png', description='secret lantern')
        self.say(f'{ONE}/b.txt', notes='a lantern note')
        self.refresh()
        hashed = []
        from rag_worker.vault_record import RecordStore
        real = RecordStore.identify
        with mock.patch.object(RecordStore, 'identify', lambda store, rel: hashed.append(rel) or real(store, rel)):
            self.assertEqual(len(self.words('lantern')['hits']), 2)
            self.assertEqual(len(self.words('lantern')['hits']), 2)
        self.assertEqual(sorted(hashed), [f'{ONE}/a.png', f'{ONE}/b.txt'], 'each original is hashed once, then vouched for by its size and date')
        write(self.one, 'a.png', picture('olive', size=(400, 300)))
        write(self.one, 'b.txt', 'five')       # the same size, other bytes
        found = self.words('lantern')
        self.assertEqual(found['hits'], [], 'a record describes the bytes it was made from')
        self.assertEqual(found['vaults'][0]['dropped'], 2)

    def test_control_characters_and_lone_surrogates_are_separators(self):
        write(self.one, 'a.txt', 'words')
        self.say(f'{ONE}/a.txt', notes='the harbour lantern')
        self.refresh()
        for query in ('lantern\x00', '\x00lantern', 'lan\x00tern', 'lantern\ud800', '\udfff', '\x00', 'lantern\x1b[0m', 'harbour\x7flantern'):
            with self.subTest(query=repr(query)):
                self.assertLessEqual(len(self.words(query)['hits']), 1)
        self.assertEqual(len(self.words('lantern\x00')['hits']), 1)

    def test_too_many_words_are_refused_and_never_dropped(self):
        write(self.one, 'a.txt', 'words')
        self.say(f'{ONE}/a.txt', notes=' '.join(f'word{n}' for n in range(exact_text.MAX_TERMS)))
        self.refresh()
        self.assertEqual(len(self.words(' '.join(f'word{n}' for n in range(exact_text.MAX_TERMS)))['hits']), 1)
        found = self.words(' '.join(f'word{n}' for n in range(exact_text.MAX_TERMS + 1)))
        self.assertEqual((found['hits'], found['vaults'][0]['searched'], found['vaults'][0]['message']), ([], False, exact_text.TOO_MANY))

    def test_offsets_count_utf16_code_units_as_the_window_does(self):
        write(self.one, 'a.txt', 'words')
        self.say(f'{ONE}/a.txt', notes='😀 lantern 𝄞 and the lantern again')
        self.refresh()
        hit = self.words('lantern')['hits'][0]
        units = hit['text'].encode('utf-16-le')
        self.assertEqual([units[start * 2:end * 2].decode('utf-16-le') for start, end in hit['match']['offsets']], ['lantern', 'lantern'])
        self.assertEqual(hit['match']['offsets'][0], [3, 10])

    def test_a_changed_index_refreshes_the_table_when_it_is_next_searched(self):
        write(self.one, 'a.txt', 'the harbour lantern')
        self.searchable()
        self.assertEqual(len(self.words('lantern')['hits']), 1)
        self.rebuild()      # every place goes, by another way than a run
        self.assertEqual(self.words('lantern')['hits'], [])
        with indexes.using(VAULT), database() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM exact_text WHERE source='place'").fetchone()[0], 0)
        vector = fake_vector('old passage').tobytes()
        source = write(self.one, 'old.mp3', b'old audio')
        with indexes.using(VAULT), database() as db:
            db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,source_name,has_audio,media_kind,status,index_version,size_bytes) VALUES('r9','Talk',?,'abc',10,0,'t',1,'audio','indexed',3,9)", (str(source),))
            db.execute('INSERT INTO passages VALUES(?,?,?,?,?,?,?,?)', ('p9', 'r9', 1.0, 2.0, 'a migrated lantern passage', None, vector, None))
        hit = self.words('lantern')['hits'][0]
        self.assertEqual((hit['id'], hit['path'], hit['place'], hit['match']['source']), ('p9', None, {'start': 1.0, 'end': 2.0}, 'passage'))
        self.assertIn(f'?vault={VAULT}', hit['media_url'])

    def test_an_unreachable_hit_is_dropped(self):
        kept = write(self.one, 'kept.txt', 'lantern kept here')
        write(self.one, 'gone.txt', 'lantern about to go')
        write(self.two, 'other.txt', 'lantern in the other folder')
        photo = write(self.one, 'photo.png', picture())
        self.searchable()
        self.say(f'{ONE}/photo.png', description='a lantern on a quay')
        self.refresh()
        self.assertEqual(len(self.words('lantern')['hits']), 4)
        (self.one / 'gone.txt').unlink()
        photo.unlink()
        found = self.words('lantern')
        self.assertEqual({hit['path'] for hit in found['hits']}, {f'{ONE}/kept.txt', f'{TWO}/other.txt'})
        self.assertEqual(found['vaults'][0]['dropped'], 2)
        narrowed = replace(self.place(), folders=self.place().folders[:1])
        found = self.words('lantern', place=narrowed)
        self.assertEqual({hit['path'] for hit in found['hits']}, {f'{ONE}/kept.txt'})
        self.assertNotIn('other', json.dumps(found))
        write(self.one, 'kept.txt', 'lantern kept, then edited')
        self.assertEqual({hit['path'] for hit in self.words('lantern', place=narrowed)['hits']}, set(), 'a changed file is not what was read')
        self.assertTrue(kept.exists())

    def test_a_query_that_spans_a_close_or_a_fence_returns_nothing(self):
        from rag_worker import task_runner
        write(self.one, 'a.txt', 'lantern words')
        self.searchable()
        real = exact_text.search

        def closing(*args):
            indexes.close(VAULT)
            indexes.open(VAULT)
            return real(*args)
        with mock.patch.object(exact_text, 'search', closing):
            self.assertEqual(self.words('lantern')['hits'], [])
        self.addCleanup(task_runner._fences.pop, VAULT, None)

        def fenced(*args):
            task_runner._fences[VAULT] = 5
            return real(*args)
        with mock.patch.object(exact_text, 'search', fenced):
            found = self.words('lantern')
        self.assertEqual((found['hits'], found['vaults'][0]['searched']), ([], False))

    def test_diacritics_and_case_are_folded_and_offsets_point_at_the_original(self):
        write(self.one, 'a.txt', 'words')
        write(self.one, 'b.txt', 'words')
        self.say(f'{ONE}/a.txt', notes='Příliš žluťoučký kůň úpěl ďábelské ódy.')
        self.say(f'{ONE}/b.txt', description='Un café crème, s’il vous plaît.')
        self.refresh()
        for query, word in (('zlutoucky kun', ['žluťoučký', 'kůň']), ('ŽLUŤOUČKÝ', ['žluťoučký']), ('cafe', ['café']), ('CAFÉ creme', ['café', 'crème'])):
            with self.subTest(query=query):
                hits = self.words(query)['hits']
                self.assertEqual(len(hits), 1)
                self.assertEqual(self.marked(hits[0]), word)

    def test_coverage_counts_what_was_looked_in(self):
        write(self.one, 'a.png', picture())
        write(self.one, 'b.png', picture('olive'))
        write(self.one, 'c.txt', 'first passage of words')
        write(self.two, 'd.txt', 'words in the other folder')
        self.searchable()
        self.say(f'{ONE}/a.png', description='a quay', notes='seen at night', tags=['harbour'])
        self.say(f'{ONE}/b.png', description='an olive tree')
        self.say(f'{ONE}/c.txt', tags=['letters'])
        self.refresh()
        words = self.words('anything')['vaults'][0]['words']
        self.assertEqual(words, {'records': 3, 'fields': {'note': 1, 'record:description': 2, 'tag': 2}, 'places': 2, 'passages': 0})
        self.assertEqual(self.words('anything', kinds=['image'])['vaults'][0]['words'], {'records': 2, 'fields': {'note': 1, 'record:description': 2, 'tag': 1}, 'places': 0, 'passages': 0})
        narrowed = replace(self.place(), folders=self.place().folders[:1])
        self.assertEqual(self.words('anything', place=narrowed)['vaults'][0]['words']['places'], 1)

    def test_without_full_text_search_the_vault_says_so_and_records_still_refresh(self):
        write(self.one, 'a.txt', 'words')
        self.say(f'{ONE}/a.txt', notes='herring')
        missing = exact_text.TABLE.replace('fts5', 'fts_absent')
        with mock.patch.object(exact_text, 'TABLE', missing):
            self.assertEqual(self.refresh(), {'items': 1, 'problems': 0})
            found = self.words('herring')
        self.assertEqual(found['hits'], [])
        self.assertEqual((found['vaults'][0]['searched'], found['vaults'][0]['message']), (False, exact_text.UNAVAILABLE))

    def test_words_and_file_names_through_the_route_take_no_inference_slot(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from rag_worker import api, browse_api
        write(self.one, 'a.txt', 'lantern words')
        self.searchable()
        app = FastAPI()
        app.include_router(browse_api.control)
        place = self.place()
        vault = {'vaultId': place.vault_id, 'epoch': place.epoch, 'record': place.record, 'folders': list(place.folders)}
        busy = mock.Mock(acquire=mock.Mock(return_value=False))
        with mock.patch.object(browse_api, 'CONTROL', 'made-up-control'), mock.patch.object(api, '_inference_slots', busy):
            client = TestClient(app)
            post = lambda **body: client.post('/api/browse-control/find', content=json.dumps({'vaults': [vault]} | body),     # escaped, so a lone surrogate travels as JSON does
                                              headers={browse_api.CONTROL_HEADER: 'made-up-control', 'content-type': 'application/json'})
            words = post(query='lantern*', method='words')
            self.assertEqual(words.status_code, 200, words.text)
            self.assertEqual([hit['path'] for hit in words.json()['hits']], [f'{ONE}/a.txt'])
            for hostile in ('lantern\u0000', '\u0000lantern\u001b'):
                answer = post(query=hostile, method='words')
                self.assertEqual((answer.status_code, len(answer.json()['hits'])), (200, 1), answer.text)
            self.assertEqual(post(query='\u0000', method='words').json()['hits'], [])
            refused = post(query='lantern\ud800', method='words')      # not valid JSON text: refused at the boundary, plainly
            self.assertEqual((refused.status_code, refused.json()['detail']), (422, 'Invalid request. Check the selected values and retry.'))
            self.assertEqual(post(query='lantern').status_code, 429, 'meaning still needs the model')
            self.assertEqual(post(picture='eA==', method='words').status_code, 422)
            names = post(query='a.txt', method='names')
            self.assertEqual(names.status_code, 200, names.text)
            self.assertEqual([hit['path'] for hit in names.json()['hits']], [f'{ONE}/a.txt'])
            contents_only = post(query='lantern', method='names')
            self.assertEqual(contents_only.status_code, 200, contents_only.text)
            self.assertEqual(contents_only.json()['hits'], [])
        busy.acquire.assert_called_once()


WORKER_PLANT = '''
import hashlib
import numpy as np
from rag_worker import desktop_inference as inference, desktop_models as models

def stable(inputs, query=False, batch_size=8):
    rows = []
    for item in inputs:
        raw = item['image'] if isinstance(item, dict) else item
        seed = hashlib.sha256(raw if isinstance(raw, bytes) else raw.encode()).digest()
        rows.append(np.random.default_rng(list(seed)).normal(size=768).astype(np.float32))
    return np.stack(rows) / np.linalg.norm(np.stack(rows), axis=1, keepdims=True)
inference.local_encode = stable
real = models.model_state
models.model_state = lambda key: {'id': key, 'name': 'Recording search', 'size_bytes': 1, 'status': 'ready', 'packages_ready': True}
'''

WORKER_SCRIPT = '''
import base64, os, time
from pathlib import Path
from rag_worker import desktop_jobs as j, task_runner as runner
from rag_worker.vault_index import indexes
manager = j.JobManager()
base = Path(os.environ['TEST_BASE'])
vault = 'a' * 32
folder, record = base / 'one', base / 'record'
folder.mkdir(); record.mkdir()
for n in range(40):
    (folder / f'{n:03}.txt').write_text(f'item number {n}')
(folder / 'page.pdf').write_bytes(base64.b64decode(os.environ['TEST_PDF']))
(folder / 'dump.sql').write_text('secret')
def where(path, **extra):
    seen = os.stat(path)
    return dict(path=str(path), device=str(seen.st_dev), inode=str(seen.st_ino), **extra)
place = runner.Place(vault, where(record), (where(folder, id='1' * 32),))
indexes.open(vault)
def verb(name, **args):
    return runner.handle(manager, place, name, args)
run = verb('makeSearchable')
assert run['state'] == 'starting', run
deadline = time.monotonic() + 120
while manager.busy() and time.monotonic() < deadline:
    time.sleep(.05)
done = verb('status', runId=run['runId'])
assert (done['state'], done['done'], done['failed']) == ('finished', 41, 0), done
assert verb('searchCoverage')['kinds']['pdf']['embedded'] == 1
hits = runner.find_places([place], 'anything', limit=50)['hits']
assert hits and all(hit['vault_id'] == vault for hit in hits), hits
assert 'page' in next(hit for hit in hits if hit['kind'] == 'pdf')['place']
assert not list(base.glob('multiwell-convert-*'))
'''


class ThroughTheWorker(unittest.TestCase):
    def test_a_vault_through_the_real_job_worker(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory).resolve()
            hooks, data = base / 'hooks', base / 'data'
            hooks.mkdir()
            data.mkdir()
            (hooks / 'sitecustomize.py').write_text(WORKER_PLANT)
            env = os.environ | dict(
                SESSION_SEARCH_DESKTOP='1', SESSION_SEARCH_DATA=str(data), SESSION_SEARCH_VAULT_INDEXES=str(base / 'indexes'), HOME=str(base), TEST_BASE=str(base),
                TEST_PDF=base64.b64encode(text_pdf('a page of perfectly good words')).decode(), PYTHONPATH=os.pathsep.join((str(hooks), str(ROOT))),
                SESSION_SEARCH_TOKEN='synthetic', SESSION_SEARCH_VERSION='task-test')
            result = subprocess.run([sys.executable, '-B', '-c', textwrap.dedent(WORKER_SCRIPT)], cwd=ROOT, env=env, text=True, capture_output=True, timeout=240)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


class PagesAsInputTests(SearchBase):
    """Ticket 33: pages and frames for any model that reads them, through the same run."""

    def parts(self, path, **kwargs):
        store, identity = self.identity(path)
        return item_parts(store, identity, **kwargs)

    def test_a_pdf_gives_its_pages_words_and_scanned_pictures_by_number(self):
        data = pdf_with_scan()
        write(self.one, 'mixed.pdf', data)
        parts = self.parts(f'{ONE}/mixed.pdf')
        self.assertIn('[Page 1]\na page of words', parts.words.decode())
        self.assertIn('[Page 2: a scanned page, given as picture 1.]', parts.words.decode())
        self.assertEqual(len(parts.pictures), 1)
        self.assertTrue(parts.pictures[0].data.startswith(b'\xff\xd8'))

    def test_a_model_without_eyes_reads_a_text_pdf_and_fails_on_a_scanned_one(self):
        write(self.one, 'text.pdf', text_pdf('a page of perfectly good words', None))
        write(self.one, 'scan.pdf', scanned_pdf())
        self.assertEqual(self.parts(f'{ONE}/text.pdf', pictures=False).pictures, ())
        with self.assertRaisesRegex(task_models.ItemFailed, 'cannot read pictures'):
            self.parts(f'{ONE}/scan.pdf', pictures=False)

    def test_too_many_scanned_pages_fail_with_a_reason(self):
        write(self.one, 'scan.pdf', scanned_pdf())
        with mock.patch.object(task_input, 'MAX_ITEM_PICTURES', 0), self.assertRaisesRegex(task_models.ItemFailed, 'more scanned pages'):
            self.parts(f'{ONE}/scan.pdf')

    def test_a_locked_pdf_says_so(self):
        write(self.one, 'locked.pdf', text_pdf('words'))
        with mock.patch.object(pdf_pages.Pages, '_read_text', side_effect=pdf_pages.LockedPdf), self.assertRaisesRegex(task_models.ItemFailed, 'password'):
            self.parts(f'{ONE}/locked.pdf')

    def test_the_tool_never_outlives_the_item_and_leaves_no_folder(self):
        write(self.one, 'text.pdf', text_pdf('a page of perfectly good words'))
        before = set(Path(tempfile.gettempdir()).glob('multiwell-convert-*'))
        self.parts(f'{ONE}/text.pdf')
        self.assertEqual(set(Path(tempfile.gettempdir()).glob('multiwell-convert-*')) - before, set())

    def test_frames_name_their_time_and_the_stretch_widens_to_the_limit(self):
        path = self.video('talk.mp4', seconds=8)
        parts = self.parts(path, frame_seconds=4)
        self.assertEqual(len(parts.pictures), 2)
        self.assertIn('frame every 4 seconds', parts.words.decode())
        self.assertIn('Picture 2: the frame at 0:00:06.', parts.words.decode())
        step, times = frame_times(7200, 30, 16)
        self.assertEqual((step, len(times)), (450, 16))
        self.assertEqual(frame_times(3, 30, 16), (30, [1.5]))

    def test_the_run_gives_a_model_the_pictures_with_the_words(self):
        calls = []

        class Eyes:
            def info(self, ref):
                return ModelInfo('Eyes', task_models.READS_PICTURES, THIS_MAC)

            def ready(self, ref):
                return None

            def call(self, ref, request):
                calls.append((task_models.item_prompt(request), [len(p.data) for p in task_models.item_pictures(request)]))
                return ModelResult('A page.')
        task_models.register_source('fake', Eyes())
        write(self.one, 'mixed.pdf', pdf_with_scan())
        task = self.verb('create', spec={'name': 'Describe', 'instruction': 'Describe it', 'model': FAKE, 'output': {'kind': 'description'}, 'scope': {'type': 'vault'}})
        view = self.work(self.verb('run', taskId=task['id'])['runId'])
        self.assertEqual((view['done'], view['failed']), (1, 0))
        (words, wants), sizes = calls[0]
        self.assertTrue(wants)
        self.assertIn('name its page or time', words)
        self.assertIn('[Page 1]', words)
        self.assertEqual(len(sizes), 1)


def pdf_with_scan():
    """One page of words and one page that is a picture, as a real mixed scan is."""
    image = picture()
    data = Image.open(io.BytesIO(image)).convert('RGB')
    stream = io.BytesIO()
    data.save(stream, format='JPEG')
    jpeg = stream.getvalue()
    words = b'BT /F1 18 Tf 40 700 Td (a page of words that is long enough to count) Tj ET'
    draw = b'q 320 0 0 240 40 400 cm /Im0 Do Q'
    objects = [b'<</Type/Catalog/Pages 2 0 R>>', b'<</Type/Pages/Kids[4 0 R 6 0 R]/Count 2>>', b'<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
               b'<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 3 0 R>>>>/Contents 5 0 R>>',
               b'<</Length %d>>\nstream\n%s\nendstream' % (len(words), words),
               b'<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</XObject<</Im0 8 0 R>>>>/Contents 7 0 R>>',
               b'<</Length %d>>\nstream\n%s\nendstream' % (len(draw), draw),
               b'<</Type/XObject/Subtype/Image/Width 320/Height 240/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode/Length %d>>\nstream\n%s\nendstream' % (len(jpeg), jpeg)]
    out, offsets = b'%PDF-1.4\n', []
    for number, body in enumerate(objects, 1):
        offsets.append(len(out))
        out += b'%d 0 obj\n%s\nendobj\n' % (number, body)
    start = len(out)
    out += b'xref\n0 9\n0000000000 65535 f \n' + b''.join(b'%010d 00000 n \n' % offset for offset in offsets)
    return out + b'trailer<</Size 9/Root 1 0 R>>\nstartxref\n%d\n%%%%EOF\n' % start


if __name__ == '__main__':
    unittest.main()
