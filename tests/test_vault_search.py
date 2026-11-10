"""Embedding as a task, the places it makes, and finding them. Made-up items in temporary folders.

No model runs and none is loaded: `local_encode` is replaced by a stable fake of the right shape.
PDFs are made here and read by the real sandboxed reader; video by the bundled ffmpeg.
"""
import base64
from contextlib import contextmanager
from dataclasses import replace
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from unittest import mock

import numpy as np
from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from rag_worker import desktop_inference, desktop_models, embedding_space, index_places, pdf_pages, task_embedding, task_input, task_ledger as ledger, task_models  # noqa: E402
from rag_worker.document_derived import Shelf  # noqa: E402
from rag_worker.document_tools import Made  # noqa: E402
from rag_worker.storage import database, index_root  # noqa: E402
from rag_worker.task_input import frame_times, item_parts  # noqa: E402
from rag_worker.task_models import THIS_MAC, ModelInfo, ModelResult  # noqa: E402
from rag_worker.task_runner import find_places, run_items, vault_store  # noqa: E402
from rag_worker.task_store import TaskError  # noqa: E402
from rag_worker.vault_index import VaultNotOpen, indexes  # noqa: E402
from test_task_runner import FAKE, HAS_SIPS, ONE, ROOT, TWO, VAULT, Base, heic, write  # noqa: E402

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

    def video(self, rel, seconds=8, audio=False):
        path = self.one / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        command = [FFMPEG, '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', f'testsrc=duration={seconds}:size=160x120:rate=4']
        if audio:
            command += ['-f', 'lavfi', '-i', f'sine=frequency=300:duration={seconds}']
        subprocess.run([*command, '-pix_fmt', 'yuv420p', str(path)], check=True, capture_output=True)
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

    @unittest.skipUnless(FFMPEG, 'needs ffmpeg')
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
        self.assertEqual(self.verb('failures', runId=view['runId'])['failures'], [{'path': f'{ONE}/bad.pdf', 'reason': task_input.UNREADABLE}])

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
        with self.assertRaisesRegex(TaskError, 'task'):
            self.verb('makeSearchable')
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
        from rag_worker import task_runner
        write(self.one, 'a.txt', 'words')
        self.addCleanup(task_runner._fences.pop, VAULT, None)
        with vault_store(self.place()) as store:
            runs = task_runner.TaskRuns(self.place(), store, self.manager)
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

    def test_there_is_no_route_to_places_that_does_not_go_through_main(self):
        from rag_worker.api import app
        self.assertNotIn('/api/find', {route.path for route in app.routes if hasattr(route, 'path')})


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

    @unittest.skipUnless(FFMPEG, 'needs ffmpeg')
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
