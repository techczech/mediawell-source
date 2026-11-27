"""Compare one checked sample through the task request, worker and Review."""
from dataclasses import replace
from io import BytesIO
import sys
from unittest import mock, skipUnless

from PIL import Image

from rag_worker import recognition, recognition_work, task_ledger, task_models
from rag_worker.storage import database
from rag_worker.task_runner import handle
from rag_worker.task_store import TaskError
from rag_worker.vault_index import VaultIndexes, indexes
from tests.test_task_runner import Base, FAKE, ONE, TWO, VAULT, FakeModel, spec


OTHER = {'source': 'second-reader', 'id': 'reader'}
LINES = ({'id': 'bottom', 'text': 'Second line'}, {'id': 'top', 'text': 'First line'})


class ReadTextComparisonTests(Base):
    def setUp(self):
        super().setUp()
        self.original = self.one / 'sample.png'
        Image.new('RGB', (40, 30), 'white').save(self.original)
        self.source = self.original.read_bytes()
        self.path = f'{ONE}/{self.original.name}'
        self.target = {'path': self.path, 'compare': True}
        self.calls = []
        self.failure = None
        self.fail_first = False
        self.second = FakeModel(reads=frozenset({'image'}))
        task_models.register_source(OTHER['source'], self.second)
        self.addCleanup(task_models._sources.pop, OTHER['source'], None)
        for engine, name in ((self.model, 'Reader A'), (self.second, 'Reader B')):
            info = replace(engine.info(None), name=name, outputs=frozenset({recognition.READ_TEXT}))
            ready = mock.patch.object(engine, 'info', side_effect=lambda ref, engine=engine, info=info:
                                      replace(info, runs=engine.runs, provider=engine.provider))
            call = mock.patch.object(engine, 'call', side_effect=self.read)
            for patcher in (ready, call):
                patcher.start()
                self.addCleanup(patcher.stop)
        self.task = self.verb('create', spec=spec(scope={'type': 'kind', 'kinds': ['image']},
                                                  output={'kind': 'read_text'}))
        self.task_id = self.task['id']

    def read(self, ref, request):
        self.calls.append((ref.source, request.page.read_raster()))
        second = ref.source == OTHER['source']
        if not second and self.fail_first:
            raise task_models.ItemFailed('First reader failed.')
        if second and self.failure:
            raise self.failure
        result = recognition.recognition_result(request, 'Different text' if second else 'First line\nSecond line',
                                                 engine='Second engine' if second else 'First engine',
                                                 model_id=ref.id, model_name='Reader B' if second else 'Reader A')
        if second:
            return result
        layout = recognition.RecognitionLayout(40, 30, (), LINES, ('top', 'bottom'))
        return replace(result, payload=replace(result.payload, layout=layout))

    def start(self):
        args = {'taskId': self.task_id, 'sampleTarget': self.target}
        self.assertEqual(self.verb('askSample', **args), {'asks': False})
        run = self.verb('sample', **args)['runId']
        self.work(run)
        return run

    def compare(self, run, cancelled=lambda: False, model=OTHER):
        args = {'taskId': self.task_id, 'sampleTarget': {'compareRunId': run},
                'candidates': [{'model': model, 'instruction': self.task['instruction']}]}
        self.assertEqual(self.verb('askSample', **args), {'asks': False})
        self.assertEqual(self.verb('sample', **args)['runId'], run)
        self.work(run, cancelled)
        return self.verb('sampleResults', runId=run)['items']

    def test_same_page_raster_runs_once_and_both_readings_have_provenance(self):
        with mock.patch.object(recognition, '_raster', wraps=recognition._raster) as render:
            rows = self.compare(self.start())
        self.assertEqual([(row['path'], row['candidate'], row['result']['recognition']['engine']) for row in rows],
                         [(self.path, 0, 'First engine'), (self.path, 1, 'Second engine')])
        self.assertEqual(render.call_count, 1)
        self.assertEqual([(source, data == self.calls[0][1]) for source, data in self.calls],
                         [(FAKE['source'], True), (OTHER['source'], True)])
        self.assertEqual(rows[0]['result']['recognition']['raster_revision'],
                         rows[1]['result']['recognition']['raster_revision'])
        # Both readers run on this Mac: Run on this page reads the page again here.
        self.assertEqual([row['pageRun'] for row in rows], ['reads', 'reads'])

    def test_interleaved_comparisons_keep_their_own_raster_until_leaving(self):
        with mock.patch.object(recognition, '_raster', wraps=recognition._raster) as render:
            first = self.start()
            second_picture = self.one / 'other.png'
            Image.new('RGB', (40, 30), 'black').save(second_picture)
            self.target = {'path': f'{ONE}/{second_picture.name}', 'compare': True}
            second = self.start()
            with indexes.using(VAULT):
                self.assertIsNotNone(task_ledger.comparison_page(first))
                self.assertIsNotNone(task_ledger.comparison_page(second))
            self.verb('stop', runId=second)  # Back to task after the first reading finished.
            with indexes.using(VAULT):
                self.assertIsNone(task_ledger.comparison_page(second))
            a, b = self.compare(first)
            self.assertEqual([a['state'], b['state']], ['done', 'done'])
            self.assertEqual(render.call_count, 2)
            self.assertEqual(self.calls[0][1], self.calls[2][1])
            self.assertNotEqual(self.calls[0][1], self.calls[1][1])
        with indexes.using(VAULT):
            self.assertIsNotNone(task_ledger.comparison_page(first))
        self.verb('stop', runId=first)
        with indexes.using(VAULT):
            self.assertIsNone(task_ledger.comparison_page(first))

    def test_footer_forecast_names_a_reading_already_waiting_in_review(self):
        run = self.start()
        self.assertEqual(self.verb('sampleResults', runId=run)['items'][0]['pageRun'], 'reads')
        page_run = self.verb('run', taskId=self.task_id, sampleRunId=run)['runId']
        self.assertEqual(self.work(page_run)['done'], 1)
        self.assertEqual(len(self.verb('reviewItems', taskId=self.task_id)['items']), 1)
        self.assertEqual(self.verb('sampleResults', runId=run)['items'][0]['pageRun'], 'waiting')
        calls = len(self.calls)
        again = self.verb('run', taskId=self.task_id, sampleRunId=run)['runId']
        self.assertEqual(self.work(again)['skipped'], 1, 'The worker skips the page, as the footer says.')
        self.assertEqual(len(self.calls), calls)

    def test_reopening_the_vault_drops_abandoned_rasters_but_preserves_work(self):
        page_run = self.verb('run', taskId=self.task_id, sampleRunId=self.start())['runId']
        self.assertEqual(self.work(page_run)['done'], 1)
        finished = self.start()
        interrupted = self.start()
        review = self.verb('reviewItems', taskId=self.task_id)['items']
        before = self.verb('sampleResults', runId=finished)
        with indexes.using(VAULT):
            task_ledger.set_state(interrupted, 'running')
            task_ledger.prepared_send(interrupted, [], [])
            task_ledger.ask_send(interrupted, 'fixture-digest', 'fixture-binding')
            self.assertTrue(task_ledger.grant_send(interrupted, 'fixture-digest', 'fixture-binding'))
            self.assertEqual(task_ledger.send_state(interrupted), 'granted')
            interrupted_run = task_ledger.run(interrupted)

        # A repeated open and the worker's separate index instance both preserve live samples.
        indexes.open(VAULT)
        worker = VaultIndexes(indexes._base)
        worker.open(VAULT, worker=True)
        with worker.using(VAULT):
            self.assertIsNotNone(task_ledger.comparison_page(finished))
            self.assertIsNotNone(task_ledger.comparison_page(interrupted))

        indexes.close(VAULT)
        indexes.open(VAULT)
        with indexes.using(VAULT):
            self.assertIsNone(task_ledger.comparison_page(finished))
            self.assertIsNone(task_ledger.comparison_page(interrupted))
            self.assertEqual(task_ledger.run(interrupted), interrupted_run)
            self.assertEqual(task_ledger.send_state(interrupted), 'granted')
        self.assertEqual(self.verb('sampleResults', runId=finished), before)
        self.assertEqual(self.verb('reviewItems', taskId=self.task_id)['items'], review)

    def test_upgrading_the_single_slot_keeps_the_reading_and_drops_the_old_raster(self):
        run = self.start()
        with indexes.using(VAULT), database() as db:
            db.execute('ALTER TABLE task_comparison_page RENAME TO comparison_before_upgrade')
            db.execute("""CREATE TABLE task_comparison_page (
                slot INTEGER PRIMARY KEY CHECK (slot = 1), run_id TEXT NOT NULL REFERENCES task_runs(id),
                fingerprint TEXT NOT NULL, raster BLOB NOT NULL, mime TEXT NOT NULL,
                width INTEGER NOT NULL, height INTEGER NOT NULL)""")
            db.execute('INSERT INTO task_comparison_page SELECT 1,* FROM comparison_before_upgrade')
            db.execute('DROP TABLE comparison_before_upgrade')

        self.assertEqual(self.verb('sampleResults', runId=run)['items'][0]['result']['text'], 'First line\nSecond line')
        with indexes.using(VAULT):
            self.assertIsNone(task_ledger.comparison_page(run))
        self.assertNotEqual(self.start(), run)

    def test_page_run_does_not_satisfy_schedule_for_a_preexisting_scheduled_task(self):
        other_picture = self.one / 'other.png'
        Image.new('RGB', (20, 20), 'black').save(other_picture)
        comparison = self.start()
        trial = self.verb('run', taskId=self.task_id, sampleRunId=comparison)['runId']
        self.assertEqual(self.work(trial)['done'], 1)
        with indexes.using(VAULT):
            self.assertIsNone(task_ledger.comparison_page(comparison))

        # Read text saves require a manual schedule. Exercise the scheduler with a legacy
        # definition, which the store can still load.
        store = self.store()
        definitions = store.load_vault_file('tasks')
        definitions.meta['entries'][0]['schedule'] = 'now'
        store.save(definitions)
        whole = self.verb('tick', idleSeconds=0)['started']
        self.assertIsNotNone(whole)
        result = self.work(whole)
        self.assertEqual((result['done'], result['skipped']), (1, 1))
        self.assertIsNone(self.verb('tick', idleSeconds=0)['started'])

    def test_no_layout_does_not_hide_text_and_layout_order_is_preserved(self):
        first, second = self.compare(self.start())
        self.assertEqual(first['result']['layout']['reading_order'], ['top', 'bottom'])
        self.assertEqual(first['result']['text'], 'First line\nSecond line')
        self.assertIsNone(second['result']['layout'])
        self.assertEqual(second['result']['text'], 'Different text')

    def test_failure_on_one_side_keeps_the_other(self):
        for error, message in ((task_models.ItemFailed('The model could not read this page.'), 'could not read'),
                               (task_models.ModelUnavailable('The model timed out.'), 'timed out')):
            with self.subTest(error=message):
                self.failure = error
                first, second = self.compare(self.start())
                self.assertEqual(first['result']['text'], 'First line\nSecond line')
                self.assertEqual(second['state'], 'failed')
                self.assertIn(message, second['reason'])

    def test_cancel_during_second_candidate_keeps_the_first(self):
        run = self.start()
        first, second = self.compare(run, cancelled=lambda: len(self.calls) == 2)
        self.assertEqual(first['result']['text'], 'First line\nSecond line')
        self.assertIsNone(second['result'])

    def test_local_only_refuses_remote_without_calling_it(self):
        self.second.runs, self.second.provider = task_models.LEAVES, 'External fixture'
        with mock.patch.object(task_models, 'vault_access', return_value=task_models.Access()):
            first, second = self.compare(self.start())
        self.assertEqual(first['state'], 'done')
        self.assertEqual(second['reason'], task_models.LOCAL_ONLY)
        self.assertEqual(len(self.calls), 1)

    def test_unclassified_remote_side_remains_refused_when_local_only_is_off(self):
        self.second.runs, self.second.provider = task_models.LEAVES, 'External fixture'
        with mock.patch.object(task_models, 'vault_access', return_value=task_models.Access(False)):
            first, second = self.compare(self.start())
        self.assertEqual(first['state'], 'done')
        self.assertEqual(second['reason'], task_models.NOT_HERE)
        self.assertEqual(len(self.calls), 1)

    def test_a_comparison_cannot_accept_directly_and_chosen_model_runs_only_on_the_sample(self):
        other_picture = self.one / 'other.png'
        Image.new('RGB', (20, 20), 'black').save(other_picture)
        run = self.start()
        with self.assertRaises(TaskError):
            self.verb('acceptSample', runId=run)
        self.compare(run)
        with self.assertRaises(TaskError):
            self.verb('acceptSample', runId=run)
        self.verb('edit', taskId=self.task_id, changes={'model': OTHER})
        self.assertEqual(self.verb('get', taskId=self.task_id)['model'], OTHER)
        self.assertEqual(self.records(), [])
        trial = self.verb('run', taskId=self.task_id, sampleRunId=run)['runId']
        self.assertEqual(self.work(trial)['done'], 1)
        review = self.verb('reviewItems', taskId=self.task_id)['items']
        self.assertEqual([(row['path'], row['proposals'][0]['text']) for row in review], [(self.path, 'Different text')])
        self.assertIsNone(self.store().load(self.path).machine_entry('read_text'))
        self.assertEqual(self.original.read_bytes(), self.source)

    def test_changed_original_does_not_reuse_the_sample_bytes(self):
        run = self.start()
        Image.new('RGB', (40, 30), 'black').save(self.original)
        first, second = self.compare(run)
        self.assertEqual(first['state'], 'done')
        self.assertEqual(second['state'], 'failed')
        self.assertIn('original changed', second['reason'])
        self.assertEqual(len(self.calls), 1)

    @skipUnless(sys.platform == 'darwin', 'The prepared PDF reader uses macOS PDFKit')
    def test_pdf_page_is_rendered_once_and_the_queue_proposes_only_that_page(self):
        pdf = self.one / 'sample.pdf'
        pages = [Image.new('RGB', (40, 30), colour) for colour in ('red', 'green', 'blue')]
        pages[0].save(pdf, save_all=True, append_images=pages[1:])
        source = pdf.read_bytes()
        self.path = f'{ONE}/{pdf.name}'
        self.target = {'path': self.path, 'page': 2, 'compare': True}
        self.verb('edit', taskId=self.task_id, changes={'scope': {'type': 'kind', 'kinds': ['pdf']}})

        picture = recognition_work.PdfRun.picture
        with mock.patch.object(recognition_work.PdfRun, 'picture', autospec=True, side_effect=picture) as render:
            run = self.start()
            a, b = self.compare(run)
        self.assertEqual(render.call_count, 1)
        self.assertEqual([a['page'], b['page']], [2, 2])
        self.assertEqual(self.calls[0][1], self.calls[1][1])
        with Image.open(BytesIO(self.calls[0][1])) as raster:
            red, green, blue = raster.getpixel((10, 10))
            self.assertGreater(green, max(red, blue))
        self.assertEqual(self.records(), [])

        trial = self.verb('run', taskId=self.task_id, sampleRunId=run)['runId']
        self.assertEqual(self.work(trial)['done'], 1)
        review = self.verb('reviewItems', taskId=self.task_id)['items']
        proposal, = review[0]['proposals']
        self.assertEqual(proposal['field'], 'read_text_page_2')
        self.verb('decideProposal', taskId=self.task_id, path=self.path, proposalId=proposal['id'],
                  action='accept', revision=review[0]['revision'])
        place = replace(self.place(), members=(ONE, TWO))
        for page in (1, 2, 3):
            view = handle(self.manager, place, 'itemRecord', {'path': self.path, 'page': page})
            expected = [('read_text', 'First line\nSecond line')] if page == 2 else []
            self.assertEqual([(entry['field'], entry['text']) for entry in view['accepted']], expected)
        self.assertEqual(pdf.read_bytes(), source)

    def test_comparison_run_refuses_to_repeat_a_completed_model(self):
        run = self.start()
        self.compare(run)
        with self.assertRaises(TaskError):
            self.compare(run)
        self.assertEqual(len(self.calls), 2)

    def test_failed_reading_a_can_retry_on_its_prepared_raster(self):
        self.fail_first = True
        with mock.patch.object(recognition, '_raster', wraps=recognition._raster) as render:
            run = self.start()
            self.fail_first = False
            self.assertEqual(self.verb('sample', taskId=self.task_id,
                candidates=[{'model': FAKE, 'instruction': self.task['instruction']}],
                sampleTarget={'compareRunId': run})['runId'], run)
            self.work(run)
        self.assertEqual(render.call_count, 1)
        self.assertEqual([(row['candidate'], row['state']) for row in
                          self.verb('sampleResults', runId=run)['items']], [(0, 'done')])

    def test_replacing_b_keeps_a_and_uses_the_same_raster(self):
        self.failure = task_models.ItemFailed('Second reader failed.')
        with mock.patch.object(recognition, '_raster', wraps=recognition._raster) as render:
            run = self.start()
            first, failed = self.compare(run)
            self.assertEqual(failed['state'], 'failed')
            self.failure = None
            alternative = OTHER | {'id': 'third-model'}
            again, second = self.compare(run, model=alternative)
        self.assertEqual(first, again)
        self.assertEqual(second['result']['recognition']['model_id'], alternative['id'])
        self.assertEqual(render.call_count, 1)
        self.assertEqual([source for source, _ in self.calls], [FAKE['source'], OTHER['source'], OTHER['source']])

    def test_stopped_side_can_retry_without_abandoning_the_sample(self):
        run = self.start()
        args = {'taskId': self.task_id, 'sampleTarget': {'compareRunId': run},
                'candidates': [{'model': OTHER, 'instruction': self.task['instruction']}]}
        self.verb('sample', **args)
        self.manager.is_busy = True
        self.assertEqual(self.verb('stop', runId=run, keepComparison=True)['state'], 'stopped')
        with indexes.using(VAULT):
            self.assertIsNotNone(task_ledger.comparison_page(run))
        self.assertEqual([row['state'] for row in self.compare(run)], ['done', 'done'])
        self.assertEqual(len(self.calls), 2)
        self.verb('stop', runId=run)
        with indexes.using(VAULT):
            self.assertIsNone(task_ledger.comparison_page(run))

    def test_can_compare_b_after_stopping_a_before_page_planning(self):
        run = self.verb('sample', taskId=self.task_id, sampleTarget=self.target)['runId']
        self.manager.is_busy = True
        self.verb('stop', runId=run, keepComparison=True)
        first, second = self.compare(run)
        self.assertEqual([first['state'], second['state']], ['failed', 'done'])
        self.assertEqual([source for source, _ in self.calls], [OTHER['source']])
