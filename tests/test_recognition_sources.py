"""Recognition model offers, adapter requests and installed-model metadata."""
import hashlib
import io
import json
import shutil
import tempfile
import unittest
from contextlib import redirect_stdout
from scripts import prepare_model_cache as cache_tool
from pathlib import Path
from unittest import mock

import httpx
from PIL import Image

from rag_worker import task_models
from tests.test_task_runner import Base, ONE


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

    def test_external_vision_providers_spend_one_slot_before_post_and_honour_refusal(self):
        from dataclasses import replace
        from rag_worker import task_sources
        from rag_worker.read_text_consent import PagePermit, REJECTED

        key = 'synthetic-service-key'
        request = task_models.ModelRequest('', 'read_text', 'image', '.png', self.page.read_raster, page=self.page)
        for provider, model, host, route, auth in (
            ('openai', 'gpt-4o', 'api.openai.com', '/v1/chat/completions', {'Authorization': 'Bearer ' + key}),
            ('openrouter', 'openai/gpt-4o', 'openrouter.ai', '/api/v1/chat/completions', {'Authorization': 'Bearer ' + key}),
            ('anthropic', 'claude-opus-4', 'api.anthropic.com', '/v1/messages',
             {'x-api-key': key, 'anthropic-version': '2023-06-01'}),
            ('google', 'gemini-2.5-flash', 'generativelanguage.googleapis.com',
             '/v1beta/models/gemini-2.5-flash:generateContent', {'x-goog-api-key': key}),
        ):
            with self.subTest(provider=provider):
                source = task_sources.ExternalSource(provider)
                ref = task_models.ModelRef(provider, model)
                permit = mock.Mock(spec=PagePermit, addresses=['192.0.2.42'])
                permit.upload.return_value = key
                posted = []

                def respond(_transport, outbound):
                    posted.append((outbound.method, outbound.url.path))
                    self.assertEqual(outbound.url.host, '192.0.2.42')
                    self.assertEqual(outbound.headers['Host'], host)
                    for header, value in auth.items():
                        self.assertEqual(outbound.headers[header], value)
                    self.assertEqual(outbound.headers['Accept-Encoding'], 'identity')
                    self.assertEqual([call[0] for call in permit.method_calls if call[0] != 'check'], ['job', 'upload'])
                    return httpx.Response(403)

                with mock.patch.object(httpx.HTTPTransport, 'handle_request', new=respond):
                    with self.assertRaises(task_models.ModelRefused):
                        source.call(ref, request)
                    self.assertEqual(posted, [])
                    approved = replace(request, page_permit=permit)
                    with self.assertRaisesRegex(task_models.ModelUnavailable, 'did not accept your key'):
                        source.call(ref, approved)
                    permit.reject.assert_called_once_with()
                    permit.job.side_effect = task_models.ItemFailed(REJECTED)
                    with self.assertRaisesRegex(task_models.ItemFailed, 'refused this submission'):
                        source.call(ref, approved)
                    self.assertEqual(posted, [('POST', route)])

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


ROOT = Path(__file__).resolve().parents[1]


REPO, REVISION = 'synthetic/model', 'a' * 40


BIG, SMALL = b'synthetic weights' * 1000, b'{"synthetic": true}'


def git_sha1(data):
    return hashlib.sha1(f'blob {len(data)}\0'.encode() + data).hexdigest()


TREE = {'model.safetensors': ('sha256', hashlib.sha256(BIG).hexdigest(), len(BIG)), 'config.json': ('git-sha1', git_sha1(SMALL), len(SMALL))}


ROWS = {'generation': {'repo': REPO, 'revision': REVISION, 'licence': 'Apache-2.0', 'size_bytes': len(BIG) + len(SMALL) + 7,
                       'files': ['model.safetensors', 'config.json']}}


class ModelCacheTests(unittest.TestCase):

    def setUp(self):
        (ROOT / '.build').mkdir(exist_ok=True)
        self.cache = Path(tempfile.mkdtemp(prefix='model-cache-', dir=ROOT / '.build'))
        self.addCleanup(shutil.rmtree, self.cache, True)

    def place(self, name, data, blob=None):
        model = self.cache / 'hub' / ('models--' + REPO.replace('/', '--'))
        stored = model / 'blobs' / (blob or TREE[name][1])
        stored.parent.mkdir(parents=True, exist_ok=True)
        stored.write_bytes(data)
        link = model / 'snapshots' / REVISION / name
        link.parent.mkdir(parents=True, exist_ok=True)
        link.symlink_to(Path('../../blobs') / stored.name)

    def run_tool(self, fetch):
        with redirect_stdout(io.StringIO()):
            code = cache_tool.main(['--verify-only'], cache=self.cache, fetch=fetch, rows=ROWS)
        return code, json.loads((self.cache / 'provenance-model-cache.json').read_text())['models']['generation']
    online = staticmethod(lambda repo, revision: (dict(TREE), None))
    offline = staticmethod(lambda repo, revision: (None, 'URLError:'))

    def test_offline_without_a_saved_tree_is_unverified(self):
        self.place('model.safetensors', BIG)
        self.place('config.json', SMALL)
        code, entry = self.run_tool(self.offline)
        self.assertEqual(code, 1)
        self.assertIn('unverifiable', entry['authority'])

    def test_self_consistent_bytes_of_another_revision_fail(self):
        other = b'other revision weights'
        self.place('model.safetensors', other, blob=hashlib.sha256(other).hexdigest())
        self.place('config.json', SMALL)
        code, entry = self.run_tool(self.online)
        self.assertEqual(code, 1)
        self.assertFalse(entry['files']['model.safetensors']['verified'])
        # And offline with the saved tree from an earlier good run.
        self.run_tool(self.online)
        code, _ = self.run_tool(self.offline)
        self.assertEqual(code, 1)

    def test_a_pinned_file_missing_from_the_published_revision_fails(self):
        self.place('model.safetensors', BIG)
        self.place('config.json', SMALL)
        code, entry = self.run_tool(lambda repo, revision: ({'model.safetensors': TREE['model.safetensors']}, None))
        self.assertEqual(code, 1)
        self.assertEqual(entry['files']['config.json']['problem'], 'no published entry for this revision')

    def test_a_published_tree_that_differs_from_its_saved_copy_fails(self):
        self.place('model.safetensors', BIG)
        self.place('config.json', SMALL)
        self.run_tool(self.online)
        changed = dict(TREE, **{'config.json': ('git-sha1', 'b' * 40, len(SMALL))})
        code, entry = self.run_tool(lambda repo, revision: (changed, None))
        self.assertEqual(code, 1)
        self.assertIn('differs from its saved copy', entry['authority'])
