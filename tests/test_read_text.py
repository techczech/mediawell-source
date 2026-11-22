"""One-image Read text through the task verbs and the existing literal index."""
from dataclasses import replace
from pathlib import Path
from unittest import mock

from PIL import Image

from rag_worker import task_models
from rag_worker.task_runner import find_words, handle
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
            with self.assertRaisesRegex(TaskError, 'Use Try on one picture for Read text'):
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
