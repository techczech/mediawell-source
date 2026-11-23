"""One-image Read text through the task verbs and the existing literal index."""
from dataclasses import replace
from io import BytesIO
from pathlib import Path
import sys
import time
from unittest import skipUnless
from unittest import mock

from PIL import Image

from rag_worker import task_models
from rag_worker.task_runner import find_words, handle, vault_store
from rag_worker.task_store import TaskError
from tests.test_task_runner import Base, ONE, TWO, spec


class ReadTextTests(Base):
    def test_sample_accept_and_search_keep_the_source_and_description(self):
        photo = self.one / 'card.jpg'
        Image.new('RGB', (160, 100), 'white').save(photo)
        original = photo.read_bytes()
        path = f'{ONE}/{photo.name}'
        description = self.verb('create', spec=spec(scope={'type': 'item', 'path': path}, review=False))
        with mock.patch.object(self.model, 'call', return_value=task_models.ModelResult('White card')):
            self.verb('run', taskId=description['id'])
            self.work()

        task = self.verb('create', spec=spec(scope={'type': 'item', 'path': path}, output={'kind': 'read_text'}))
        from rag_worker.recognition import READ_TEXT, recognition_result
        from rag_worker.task_models import ItemFailed

        def call(ref, request):
            self.assertEqual(request.page.source_revision, self.store().identify(path).fingerprint)
            self.assertEqual(request.page.mime, 'image/jpeg')
            return recognition_result(request, 'Amber lighthouse\nPaper boat', engine='Synthetic engine',
                                      model_id=ref.id, model_name='Fixture reader', model_version='fixture-sha',
                                      method='engine', instruction_revision='fixture-1')

        info = self.model.info(None)
        with mock.patch.object(self.model, 'info', return_value=replace(info, outputs=frozenset({READ_TEXT}))), \
                mock.patch.object(self.model, 'call', side_effect=call):
            run = self.verb('sample', taskId=task['id'])
            self.assertEqual(self.work()['done'], 1)
            self.assertIsNone(self.store().load(path).machine_entry('read_text'))
            self.verb('acceptSample', runId=run['runId'])
            self.verb('acceptSample', runId=run['runId'])  # retry is idempotent
            with mock.patch.object(self.model, 'call', side_effect=ItemFailed('Failed fixture run.')):
                failed = self.verb('sample', taskId=task['id'])
                self.assertEqual(self.work()['failed'], 1)
                sample = self.verb('sampleResults', runId=failed['runId'])
                self.assertEqual((sample['incomplete'], sample['items'][0]['reason']), (0, 'Failed fixture run.'))
                with self.assertRaises(TaskError):
                    self.verb('acceptSample', runId=failed['runId'])

        item = self.store().load(path)
        active = item.machine_entry('read_text')['active']
        self.assertEqual(active['text'], 'Amber lighthouse\nPaper boat')
        self.assertEqual(active['recognition']['model_version'], 'fixture-sha')
        self.assertEqual(item.machine_entry('description')['active']['text'], 'White card')
        place = replace(self.place(), members=(ONE, TWO))
        view = handle(self.manager, place, 'itemRecord', {'path': path})
        self.assertEqual({entry['field']: entry['text'] for entry in view['accepted']},
                         {'description': 'White card', 'read_text': 'Amber lighthouse\nPaper boat'})
        reading = next(entry for entry in view['accepted'] if entry['field'] == 'read_text')
        self.assertEqual(reading['recognition']['instruction_revision'], 'fixture-1')
        self.assertEqual(reading['recognition']['record_entry'], active['id'])
        hits = find_words([self.place()], 'lighthouse')['hits']
        self.assertEqual([(hit['path'], hit['match']['source']) for hit in hits], [(path, 'record:read_text')])
        self.assertEqual(photo.read_bytes(), original)


    def test_incomplete_and_stale_samples_cannot_replace_an_accepted_empty_reading(self):
        from rag_worker.recognition import READ_TEXT, recognition_result

        photo = self.one / 'blank.png'
        Image.new('RGB', (32, 32), 'white').save(photo)
        path = f'{ONE}/{photo.name}'
        task = self.verb('create', spec=spec(scope={'type': 'item', 'path': path}, output={'kind': READ_TEXT}))
        info = replace(self.model.info(None), outputs=frozenset({READ_TEXT}))

        def sample(text, truncated=False):
            def call(ref, request):
                return recognition_result(request, text, engine='Fixture', model_id=ref.id,
                                          model_name='Fixture', truncated=truncated)
            with mock.patch.object(self.model, 'info', return_value=info), mock.patch.object(self.model, 'call', side_effect=call):
                run_id = self.verb('sample', taskId=task['id'])['runId']
                self.work()
                return run_id

        incomplete = sample('Partial reading', truncated=True)
        answer = self.verb('sampleResults', runId=incomplete)
        self.assertEqual(answer['items'][0]['state'], 'incomplete')
        self.assertEqual((answer['total'], answer['done'], answer['incomplete'], answer['failed'], answer['remaining']), (1, 0, 1, 0, 0))
        self.assertEqual(answer['items'][0]['result']['text'], 'Partial reading')
        self.assertIn('cut off', answer['items'][0]['reason'])
        summary = self.verb('runSummary', runId=incomplete)
        self.assertEqual((summary['incomplete'], summary['failed'], summary['pending']), (1, 0, 0))
        self.assertEqual(self.verb('failures', runId=incomplete)['failures'], [])
        with self.assertRaises(TaskError):
            self.verb('acceptSample', runId=incomplete)

        for verb in ('askRetry', 'retryItems'):
            with self.assertRaisesRegex(TaskError, 'Start a new Read text run'):
                self.verb(verb, taskId=task['id'], runId=incomplete, paths=[path])
        old_candidate = sample('Earlier candidate')
        blank = sample('')
        self.verb('acceptSample', runId=blank)
        self.assertEqual(self.store().load(path).machine_entry(READ_TEXT)['active']['text'], '')
        with self.assertRaisesRegex(TaskError, 'accepted reading changed'):
            self.verb('acceptSample', runId=old_candidate)

        changed = sample('Prepared from an earlier source')
        Image.new('RGB', (32, 32), 'black').save(photo)
        with self.assertRaisesRegex(TaskError, 'original changed'):
            self.verb('acceptSample', runId=changed)
        self.assertEqual(self.store().load(path).machine_entry(READ_TEXT)['active']['text'], '')


@skipUnless(sys.platform == 'darwin', 'The prepared PDF reader uses macOS PDFKit')
class PageReadingTests(Base):
    def setUp(self):
        super().setUp()
        from rag_worker.recognition import READ_TEXT
        info = replace(self.model.info(None), reads=frozenset({'image'}), outputs=frozenset({READ_TEXT}))
        override = mock.patch.object(self.model, 'info', return_value=info)
        override.start()
        self.addCleanup(override.stop)
        self.pdf = self.one / 'scan.pdf'
        self.path = f'{ONE}/{self.pdf.name}'
        self.write_pdf('red', 'green', 'blue')

    def write_pdf(self, *colours):
        pages = [Image.new('RGB', (60, 80), colour) for colour in colours]
        pages[0].save(self.pdf, save_all=True, append_images=pages[1:])

    def task(self, scope):
        return self.verb('create', spec=spec(name='Read scan', scope=scope, output={'kind': 'read_text'}, review=False))

    def read(self, text):
        from rag_worker.recognition import VISION_INSTRUCTION, recognition_result
        from rag_worker.task_models import item_pictures, item_prompt

        def call(ref, request):
            self.assertEqual(item_prompt(request), (VISION_INSTRUCTION, True))
            self.assertEqual(request.kind, 'image')
            self.assertEqual(len(item_pictures(request)), 1)
            with Image.open(BytesIO(request.page.read_raster())) as image:
                pixel = image.getpixel((image.width // 2, image.height // 2))
            return recognition_result(request, text(request.page, pixel), engine='Fixture', model_id=ref.id, model_name='Reader')

        return mock.patch.object(self.model, 'call', side_effect=call)

    def review(self, task):
        return self.verb('reviewItems', taskId=task['id'])['items']

    def decide(self, task, item, action='accept'):
        return self.verb('decideProposal', taskId=task['id'], path=item['path'],
                         proposalId=item['proposals'][0]['id'], action=action, revision=item['revision'])

    def item(self, page):
        return handle(self.manager, replace(self.place(), members=(ONE, TWO)), 'itemRecord',
                      {'path': self.path, 'page': page})

    def accept_page(self, page, text):
        task = self.task({'type': 'item', 'path': self.path, 'pages': [page]})
        with self.read(lambda *_: text):
            self.verb('run', taskId=task['id'])
            self.assertEqual(self.work()['done'], 1)
        proposal, = self.review(task)
        self.decide(task, proposal)

    def annotate_pdf(self):
        with vault_store(self.place()) as store:
            record = store.load(self.path)
            record.set_notes('Manuscript annotation')
            record.set_tags(['botanical'])
            store.save(record)

    def test_kept_copy_update_keeps_readings_on_the_previous_copy(self):
        from rag_worker import kept_copy
        from rag_worker.recognition import reading_field
        from tests.test_kept_copy import identity

        support = self.base_path / 'support'
        support.mkdir(mode=0o700)
        source, storage = identity(self.one), identity(support)
        kept = kept_copy.copy_folder(source, storage, TWO, lambda _: None)
        copied = identity(Path(kept['path'])) | {'id': TWO, 'placement': 'beside'}
        place = self.place()
        place = replace(place, folders=(place.folders[0], copied))
        self.path = f'{TWO}/{self.pdf.name}'
        previous_path = f'{TWO}/scan (previous copy).pdf'
        field = reading_field(1)

        with mock.patch.object(self, 'place', return_value=place):
            self.accept_page(1, 'Earlier sunflower')
            self.accept_page(1, 'Current daffodil')
            self.annotate_pdf()
            with vault_store(place) as store:
                shelf = store.load(self.path).meta['reading_store_id']
            hit, = find_words([place], 'daffodil')['hits']
            self.assertEqual(hit['path'], self.path)

            self.write_pdf('black', 'white')
            kept_copy.update_copy(source, storage, TWO, kept, lambda _: None, check_every_file=True)
            for word in ('daffodil', 'annotation', 'botanical'):
                hit, = find_words([place], word)['hits']
                self.assertEqual(hit['path'], previous_path)
            hit, = find_words([place], 'daffodil')['hits']
            self.assertEqual(hit['place'], {'page': 1})
            view = handle(self.manager, replace(place, members=(ONE, TWO)), 'itemRecord',
                          {'path': hit['path'], 'page': hit['place']['page']})
            reading, = view['accepted']
            self.assertEqual(reading['text'], 'Current daffodil')
            self.assertEqual(reading['recognition']['record_entry'], hit['match']['readingRevision'])
            self.assertEqual((view['notes'], view['tags']['person']), ('Manuscript annotation', ['botanical']))

            with vault_store(place) as store:
                previous, fresh = store.load(previous_path), store.load(self.path)
                self.assertEqual(previous.meta['reading_store_id'], shelf)
                self.assertEqual([entry['text'] for entry in previous.earlier_readings(field)], ['Earlier sunflower'])
                self.assertIsNone(fresh.machine_entry(field))
                self.assertEqual(fresh.earlier_readings(field), [])
            self.accept_page(1, 'New lily')
            with vault_store(place) as store:
                fresh = store.load(self.path)
                self.assertNotEqual(fresh.meta['reading_store_id'], shelf)
                self.assertEqual(fresh.earlier_readings(field), [])

    def reading_attachment(self):
        from rag_worker.recognition import reading_field

        self.accept_page(1, 'Scarlet hibiscus')
        self.accept_page(2, 'Violet iris')
        self.annotate_pdf()
        self.assertEqual(len(find_words([self.place()], 'hibiscus')['hits']), 1)
        record = self.store().load(self.path)
        body = record.machine_entry(reading_field(1))['active']['reading_body']
        return self.record / '_multiwell' / 'readings' / record.meta['reading_store_id'] / 'bodies' / (body + '.json')

    def assert_reading_unavailable(self):
        from rag_worker.vault_index import indexes

        place = self.place()
        # Even an index built before the problem cannot return a stale reading citation.
        self.assertEqual(find_words([place], 'hibiscus')['hits'], [])
        with vault_store(place) as store:
            self.assertEqual(indexes.replace_record_items(place.vault_id, store), {'items': 1, 'problems': 0})
        for word in ('annotation', 'botanical', 'iris'):
            hit, = find_words([place], word)['hits']
            self.assertEqual(hit['path'], self.path)
        self.assertEqual(hit['place'], {'page': 2})
        view = self.item(1)
        reading, = view['accepted']
        self.assertTrue(reading['recognition']['unavailable'])
        self.assertEqual(reading['text'], '')
        self.assertEqual((view['notes'], view['tags']['person']), ('Manuscript annotation', ['botanical']))
        self.assertEqual(self.item(2)['accepted'][0]['text'], 'Violet iris')

    def test_missing_reading_body_leaves_the_pdf_record_readable(self):
        attachment = self.reading_attachment()
        record_path = self.record / (self.path + '.md')
        record = record_path.read_bytes()
        moved = self.base_path / 'missing-reading.json'
        original = attachment.read_bytes()
        attachment.rename(moved)

        self.assert_reading_unavailable()
        self.assertFalse(attachment.exists())
        self.assertEqual(moved.read_bytes(), original)
        self.assertEqual(record_path.read_bytes(), record)

    def test_damaged_reading_body_leaves_the_pdf_record_readable(self):
        attachment = self.reading_attachment()
        record_path = self.record / (self.path + '.md')
        record = record_path.read_bytes()
        damaged = b'{"text": "Unverified replacement words"}'
        attachment.write_bytes(damaged)

        self.assert_reading_unavailable()
        self.assertEqual(find_words([self.place()], 'unverified')['hits'], [])
        self.assertEqual(attachment.read_bytes(), damaged)
        self.assertEqual(record_path.read_bytes(), record)

    def test_only_selected_page_is_rendered_accepted_and_cited(self):
        from rag_worker.pdf_pages import Pages
        from rag_worker.recognition import reading_field

        original = self.pdf.read_bytes()
        task = self.task({'type': 'item', 'path': self.path, 'pages': [2]})
        self.assertTrue(task['review'])
        calls = []
        old_tool = Pages._tool

        def tool(pages, what):
            calls.append(what)
            return old_tool(pages, what)

        def words(page, pixel):
            self.assertEqual(page.page_number, 2)
            self.assertGreater(pixel[1], max(pixel[0], pixel[2]) + 40)
            return 'Emerald orchard'

        with self.read(words), mock.patch.object(Pages, '_tool', tool):
            trial = self.verb('sample', taskId=task['id'], sampleTarget={'path': self.path, 'page': 2})['runId']
            self.assertEqual(self.work()['done'], 1)
            self.assertEqual(self.verb('sampleResults', runId=trial)['items'][0]['page'], 2)
            self.assertIsNone(self.store().load(self.path))
            queued = self.verb('run', taskId=task['id'])
            self.assertEqual(self.work(queued['runId'])['done'], 1)
        self.assertEqual([request for request in calls if request != 'count'], ['2', '2'])
        self.assertEqual(find_words([self.place()], 'orchard')['hits'], [])
        proposal, = self.review(task)
        self.assertEqual(proposal['proposals'][0]['recognition']['page'], 2)
        self.decide(task, proposal)
        reading, = self.item(2)['accepted']
        hit, = find_words([self.place()], 'orchard')['hits']
        self.assertEqual((hit['path'], hit['place'], hit['match']['source'], hit['match']['readingRevision']),
                         (self.path, {'page': 2}, 'record:read_text', reading['recognition']['record_entry']))
        self.assertEqual(self.item(1)['accepted'], [])
        self.assertEqual(self.item(3)['accepted'], [])
        self.assertIsNone(self.store().load(self.path).machine_entry(reading_field(3)))
        self.assertEqual(self.pdf.read_bytes(), original)

    def test_mixed_queue_failure_cancel_discard_and_stale_reacceptance(self):
        from rag_worker.recognition import reading_field

        photo = self.two / 'cockle.png'
        Image.new('RGB', (40, 45), 'white').save(photo)
        original_photo = photo.read_bytes()
        photo_path = f'{TWO}/{photo.name}'
        task = self.task({'type': 'kind', 'kinds': ['image', 'pdf']})
        calls = []

        def words(page, _):
            calls.append(page.page_number)
            if page.page_number == 2:
                raise task_models.ItemFailed('Synthetic page failure.')
            return {1: 'Scarlet sign', 3: '', None: 'White cockle'}[page.page_number]

        with self.read(words):
            self.manager.is_busy = True
            run = self.verb('run', taskId=task['id'])
            self.assertEqual(run['state'], 'queued')
            self.manager.is_busy = False
            self.assertEqual(self.verb('tick', idleSeconds=0)['started'], run['runId'])
            done = self.work()
        self.assertCountEqual(calls, [1, 2, 3, None])
        self.assertEqual((done['done'], done['failed'], done['remaining']), (3, 1, 0))
        self.assertEqual(find_words([self.place()], 'scarlet')['hits'], [])
        self.assertEqual(self.verb('runItems', runId=run['runId'])['items'][1]['page'], 2)

        def pending(path, page):
            return next(item for item in self.review(task) if item['path'] == path and item['proposals'][0]['recognition']['page'] == page)

        self.decide(task, pending(self.path, 1))
        self.decide(task, pending(self.path, 3))
        self.decide(task, pending(photo_path, None), 'reject')
        self.assertEqual(self.item(3)['accepted'][0]['text'], '')
        self.assertEqual(find_words([self.place()], 'cockle')['hits'], [])
        old = self.item(1)['accepted'][0]['recognition']['record_entry']

        with self.read(words):
            again = self.verb('run', taskId=task['id'])
            self.assertEqual(self.work(again['runId'])['skipped'], 2)
            self.assertEqual(self.verb('runSummary', runId=again['runId'])['skipped'], 2)
        kept_photo = pending(photo_path, None)
        self.decide(task, kept_photo, 'reject')
        self.verb('edit', taskId=task['id'], changes={'model': {'source': 'fake', 'id': 'alternate'}})
        cancelled = False

        def cancel_this_page(page, _):
            nonlocal cancelled
            cancelled = page.page_number == 2
            return 'Kept page' if page.page_number == 1 else 'Late page'

        with self.read(cancel_this_page):
            running = self.verb('run', taskId=task['id'])
            paused = self.work(cancelled=lambda: cancelled)
            self.assertEqual((paused['done'], paused['remaining']), (1, 3))
            stopped = self.verb('stop', runId=running['runId'])
        self.assertEqual(stopped['state'], 'stopped')
        kept, = self.review(task)
        self.assertEqual(kept['proposals'][0]['recognition']['page'], 1)
        self.decide(task, kept, 'reject')
        self.assertEqual(self.item(1)['accepted'][0]['recognition']['record_entry'], old)

        single = self.task({'type': 'item', 'path': self.path, 'pages': [1]})
        with self.read(lambda *_: 'Earlier proposal'):
            self.verb('run', taskId=single['id'])
            self.work()
        self.write_pdf('orange', 'green', 'blue')
        updated_pdf = self.pdf.read_bytes()
        self.assertTrue(self.item(1)['accepted'][0]['recognition']['stale'])
        self.assertEqual(find_words([self.place()], 'scarlet')['hits'], [])
        stale, = self.review(single)
        with self.assertRaisesRegex(TaskError, 'original changed'):
            self.decide(single, stale)
        self.decide(single, stale, 'reject')

        with self.read(lambda *_: 'Amber lantern'):
            self.verb('run', taskId=single['id'])
            self.work()
        fresh, = self.review(single)
        from rag_worker.vault_index import indexes
        with mock.patch.object(indexes, 'refresh_record_item', return_value=False), mock.patch.object(indexes, 'sync_records', return_value=False):
            self.assertTrue(self.decide(single, fresh)['indexPending'])
            self.assertEqual(find_words([self.place()], 'scarlet')['hits'], [])
        current, = find_words([self.place()], 'lantern')['hits']
        self.assertEqual(current['place'], {'page': 1})
        self.assertNotEqual(current['match']['readingRevision'], old)
        self.assertFalse(self.item(1)['accepted'][0]['recognition']['stale'])
        self.assertTrue(self.item(3)['accepted'][0]['recognition']['stale'])
        record = self.store().load(self.path)
        entry = record.machine_entry(reading_field(1))
        self.assertEqual((record.reading_value(entry['active'])['text'], record.earlier_readings(reading_field(1))[0]['text']),
                         ('Amber lantern', 'Scarlet sign'))
        self.assertEqual(entry['earlier'], [])
        with self.read(lambda *_: 'Amber lantern'):
            self.verb('run', taskId=single['id'])
            self.work()
        same_words, = self.review(single)
        with mock.patch.object(indexes, 'refresh_record_item', return_value=False), mock.patch.object(indexes, 'sync_records', return_value=False):
            self.assertTrue(self.decide(single, same_words)['indexPending'])
            self.assertEqual(find_words([self.place()], 'lantern')['hits'], [])
        cited_again, = find_words([self.place()], 'lantern')['hits']
        self.assertNotEqual(cited_again['match']['readingRevision'], current['match']['readingRevision'])
        self.assertEqual(self.pdf.read_bytes(), updated_pdf)
        self.assertEqual(photo.read_bytes(), original_photo)


    def dense(self, count):
        surface = Image.new('RGB', (16, 18), 'navy')
        surface.save(self.pdf, save_all=True, append_images=[surface] * (count - 1))
        return self.pdf.read_bytes()

    def test_five_dense_pdf_runs_discard_bodies_and_bound_the_record(self):
        original = self.dense(40)
        task = self.task({'type': 'kind', 'kinds': ['pdf']})
        record_path = self.record / (self.path + '.md')
        store = self.store()
        text = ('A mixed-case sample of dense pages with numerals 123456789. ' * 1200)[:63_500]
        sizes = []
        for attempt in range(5):
            with self.read(lambda *_: text):
                self.verb('run', taskId=task['id'])
                state = self.work()
            self.assertEqual((state['done'], state['failed'], state['skipped']), (40, 0, 0))
            record = store.load(self.path)
            pending = record.pending_proposals()
            self.assertEqual(len(pending), 40)
            self.assertEqual(record.reading_value(pending[-1])['text'], text)
            for _ in range(40):
                record = store.load(self.path)
                proposal = record.pending_proposals()[0]
                self.verb('decideProposal', taskId=task['id'], path=self.path, proposalId=proposal['id'],
                          action='reject', revision=record._base)
            settled = store.load(self.path)
            self.assertEqual(len(settled.proposals), 40)
            self.assertTrue(all('text' not in proposal and 'reading_body' not in proposal for proposal in settled.proposals))
            self.assertEqual(list(self.record.glob('_multiwell/readings/*/bodies/*.json')), [])
            self.assertEqual(len(list(self.record.glob('_multiwell/readings/*/discarded-*/*.json'))), 40 * attempt)
            sizes.append(record_path.stat().st_size)
        self.assertLess(max(sizes), 128 * 1024, sizes)
        self.assertEqual(self.pdf.read_bytes(), original)
        print(f'40 dense pages, five discard rounds, hot record bytes {sizes}', flush=True)

    def test_three_hundred_dense_pages_complete_with_one_checked_pdf_copy(self):
        original = self.dense(300)
        task = self.task({'type': 'kind', 'kinds': ['pdf']})
        from rag_worker.recognition_work import open_pdf
        text = ('A dense synthetic page with words and numbers. ' * 1500)[:63_500]
        started = time.monotonic()
        with self.read(lambda *_: text), mock.patch('rag_worker.recognition_work.open_pdf', wraps=open_pdf) as prepare:
            self.verb('run', taskId=task['id'])
            state = self.work()
        seconds = time.monotonic() - started
        self.assertEqual((state['done'], state['failed']), (300, 0))
        self.assertEqual(prepare.call_count, 1)
        self.assertLess(seconds, 180, f'300 pages took {seconds:.1f}s')
        record_size = (self.record / (self.path + '.md')).stat().st_size
        self.assertLess(record_size, 1024 * 1024)
        self.assertEqual(self.pdf.read_bytes(), original)
        print(f'300 dense pages in {seconds:.1f}s, hot record {record_size} bytes', flush=True)


class RecognitionSourceTests(Base):
    def setUp(self):
        super().setUp()
        from rag_worker.recognition import page_of
        photo = self.one / 'sign.png'
        Image.new('RGB', (64, 64), 'white').save(photo)
        store = self.store()
        self.page = page_of(store, store.identify(f'{ONE}/{photo.name}'), '.png')

    def test_vision_sources_send_the_fixed_instruction_and_mark_truncation(self):
        from rag_worker import task_sources
        from rag_worker.ollama_recognition import OllamaRecognitionSource
        from rag_worker.recognition import VISION_INSTRUCTION, VISION_REVISION
        request = task_models.ModelRequest('Ignored', 'read_text', 'image', '.png', lambda: self.fail('Original read'),
                                           page=self.page)
        lm = task_sources.LMStudioSource()
        ref = task_models.ModelRef('lmstudio', 'local-vision')
        chat = {'model': ref.id, 'choices': [{'message': {'content': 'Long reading'}, 'finish_reason': 'length'}]}
        with mock.patch.object(lm, 'owner', return_value='1'), \
                mock.patch.object(lm, '_models', return_value={ref.id: task_models.READS_PICTURES}), \
                mock.patch.object(task_sources, '_exchange', return_value=(200, chat)) as exchange:
            result = lm.call(ref, request)
        parts = exchange.call_args.kwargs['payload']['messages'][0]['content']
        self.assertEqual(parts[0]['text'], VISION_INSTRUCTION)
        self.assertTrue(parts[1]['image_url']['url'].startswith('data:image/png;base64,'))
        self.assertEqual(result.payload.state, 'incomplete')
        self.assertEqual(result.payload.provenance.instruction_revision, VISION_REVISION)

        ollama = OllamaRecognitionSource()
        tag = {'name': 'fixture:latest', 'size': 10, 'digest': 'a' * 64}
        answer = {'model': tag['name'], 'message': {'role': 'assistant', 'content': ''}, 'done': True, 'done_reason': 'stop'}
        budgets = []
        advertised = {'general.architecture': 'fixture', 'fixture.context_length': 32768}

        def exchange_ollama(method, route, payload=None, **_):
            if route == '/api/tags':
                return {'models': [tag]}
            if route == '/api/show':
                return {'capabilities': ['vision', 'completion'], 'model_info': advertised}
            budgets.append((payload['options']['num_ctx'], payload['options']['num_predict']))
            self.assertFalse(payload['truncate'])
            self.assertEqual(payload['messages'][0]['content'], VISION_INSTRUCTION)
            self.assertEqual(len(payload['messages'][0]['images']), 1)
            return answer

        with mock.patch.object(ollama, 'owner', return_value='2'), mock.patch.object(ollama, '_request', side_effect=exchange_ollama):
            ref, = ollama.listing(None)
            result = ollama.call(ref, request)
            self.assertEqual(result.text, '')
            self.assertEqual(result.payload.state, 'complete')
            self.assertEqual(result.payload.provenance.model_version, tag['digest'])
            self.assertEqual(budgets[0][1], 8192)
            self.assertLess(budgets[0][0], advertised['fixture.context_length'])
            advertised['fixture.context_length'] = 4096
            answer.update(done_reason='length')
            self.assertEqual(ollama.call(ref, request).payload.state, 'incomplete')
            self.assertEqual(budgets[-1], (4096, 2048))
            # A previously offered tag that changes to a forwarding stub cannot receive the image.
            tag['remote_host'] = 'outside.invalid'
            with self.assertRaises(task_models.ItemFailed):
                ollama.call(ref, request)

    def test_local_only_refuses_an_external_reading_before_calling_the_model(self):
        from rag_worker import task_sources
        external = task_sources.ExternalSource('openai')
        ref = task_models.ModelRef('openai', 'fixture')
        request = task_models.ModelRequest('', 'read_text', 'image', '.png', self.page.read_raster, page=self.page)
        with mock.patch.object(task_sources, 'vault_access', return_value=task_models.Access()), \
                mock.patch.object(task_models, 'vault_access', return_value=task_models.Access()), \
                mock.patch.object(external, 'call') as call, \
                mock.patch.dict(task_models._sources, {'openai': external}, clear=True):
            self.assertEqual(task_models.offers(self.place().vault_id)['models'], [])
            with self.assertRaisesRegex(task_models.ModelRefused, 'Local only'):
                task_models.call_model(ref, request, vault_id=self.place().vault_id)
            call.assert_not_called()

    def test_checkpoint_code_hook_is_refused_before_import_or_load(self):
        from rag_worker.mlx_recognition import read_photo
        (self.base_path / 'config.json').write_text('{"model_type":"paddleocr_vl","model_file":"outside.py"}')
        with self.assertRaisesRegex(task_models.ItemFailed, 'built-in architecture'):
            read_photo(self.base_path, 'sample/model', self.one / 'sign.png')

    def test_metadata_pins_weights_and_skips_repository_code(self):
        from rag_worker import recognition_models, task_sources
        revision = 'a' * 40
        files = [
            {'rfilename': 'config.json', 'size': 500},
            {'rfilename': 'model.safetensors', 'size': 12345},
            {'rfilename': 'model.py', 'size': 200},
            {'rfilename': 'pytorch_model.bin', 'size': 100},
        ]
        with mock.patch.object(task_sources, '_exchange', return_value=(200, {'sha': revision, 'siblings': files, 'cardData': {'license': 'mit'}})):
            row = recognition_models.inspect('test/compatible-model')
            self.assertEqual((row['revision'], row['size_bytes'], row['licence']), (revision, 12845, 'mit'))
            self.assertEqual(row['files'], ['config.json', 'model.safetensors'])
            with self.assertRaisesRegex(Exception, 'Choose a public'):
                recognition_models.inspect('test/compatible-model', 'b' * 40)

    def test_removal_owns_partial_files_and_download_uses_the_reviewed_revision(self):
        import types
        from rag_worker import recognition_models

        repo, revision = 'sample/model', 'a' * 40
        key = recognition_models._key(repo, revision)
        row = {'id': key, 'repo': repo, 'revision': revision,
               'files': ['config.json', 'model.safetensors']}
        calls = []

        def download_file(repo_id, filename, **options):
            self.assertEqual((repo_id, options['revision'], options['endpoint'], options['token']),
                             (repo, revision, 'https://huggingface.co', False))
            cache = Path(options['cache_dir'])
            calls.append(filename)
            target = cache / filename
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text('Synthetic model file')

        def snapshot(repo_id, **options):
            self.assertEqual((repo_id, options['revision'], options['local_files_only'], options['token']),
                             (repo, revision, True, False))
            return options['cache_dir']

        hub = types.SimpleNamespace(hf_hub_download=download_file, snapshot_download=snapshot,
                                    constants=types.SimpleNamespace(HF_HUB_DISABLE_XET=False))
        with mock.patch.object(recognition_models, 'DATA', self.base_path), \
                mock.patch.object(recognition_models, 'DESKTOP', False), \
                mock.patch.dict('sys.modules', huggingface_hub=hub), \
                mock.patch('signal.signal'), mock.patch.dict('os.environ'):
            self.assertEqual(recognition_models.register(row), key)
            self.assertEqual(calls, [])
            recognition_models.download(key)
            self.assertEqual(calls, row['files'])
            self.assertTrue(hub.constants.HF_HUB_DISABLE_XET)
            cache = recognition_models._cache(key)
            (cache / 'partial').touch()
            sibling = cache.parent / 'unrelated'
            sibling.mkdir()
            recognition_models.remove(key)
            self.assertFalse(cache.exists())
            self.assertTrue(sibling.exists())
            self.assertEqual(recognition_models.catalogue(), {})

    def test_mlx_output_budget_reserves_the_expanded_picture_and_instruction(self):
        from rag_worker.mlx_recognition import _output_budget

        self.assertEqual(_output_budget({'max_position_embeddings': 131072}, 3000), 8192)
        config = {'text_config': {'max_position_embeddings': 8192}, 'max_position_embeddings': 131072}
        self.assertEqual(_output_budget(config, 1700), 6492)
        with self.assertRaisesRegex(task_models.ItemFailed, 'fills this model'):
            _output_budget(config, 8192)

    def test_lm_studio_shares_listener_check_during_offer_refresh(self):
        from rag_worker import task_sources

        clock = [0.0]
        lm = task_sources.LMStudioSource(clock=lambda: clock[0])
        models = {name: task_models.READS_PICTURES for name in ('one', 'two')}
        with mock.patch.object(lm, '_models', return_value=models), mock.patch.object(lm, 'owner', return_value='42') as owner:
            for _ in range(2):
                for ref in lm.listing(None):
                    self.assertIn('read_text', lm.info(ref).outputs)
            owner.assert_called_once()
            clock[0] = task_sources.LISTING_SECONDS
            lm.info(task_models.ModelRef('lmstudio', 'one'))
            self.assertEqual(owner.call_count, 2)
