"""Opt-in proof for LM Studio using only downloaded models and a disposable vault.

Run from the checkout:
    mkdir -p .build/live-07
    TMPDIR="$PWD/.build/live-07" MULTIWELL_LM_STUDIO_LIVE=1 .venv/bin/python -B -m tests.test_lm_studio_live

The harness uses the local CLI, sends synthetic text and a picture, and restores the server and model state.
"""
import json
import os
from pathlib import Path
import signal
import subprocess
import unittest
from unittest import mock

from PIL import Image

from rag_worker import task_models, task_sources
from rag_worker.task_models import ModelRef
from tests.test_task_runner import Base, ONE, VAULT, spec, write

LOCAL_CLI = Path.home() / '.cache/lm-studio/bin/lms'
PORT = 1234
MAX_MODEL_BYTES = 8 * 1024**3
CONTEXT_LENGTH = 4096


@unittest.skipUnless(os.environ.get('MULTIWELL_LM_STUDIO_LIVE') == '1', 'LM Studio live check is opt-in')
class LMStudioLiveTests(Base):
    def cli(self, *args):
        try:
            return subprocess.run([LOCAL_CLI, *args], capture_output=True, text=True, check=True, timeout=120).stdout
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
            self.fail(f'LM Studio CLI could not complete {args[0]} (exit {getattr(error, "returncode", "timeout")}).')

    def status(self):
        return json.loads(self.cli('server', 'status', '--json'))

    def loaded(self):
        return {row['identifier'] for row in json.loads(self.cli('ps', '--json'))}

    def offers(self, kind=None):
        self.source.seen_at = None
        return task_models.offers(VAULT, kind)

    def verify_stopped(self, model):
        self.assertFalse(self.status()['running'])
        self.assertEqual(self.offers(), {'models': [], 'states': {'lmstudio': 'not-running'}})
        self.assertEqual(self.source.ready(ModelRef('lmstudio', model)), task_sources.NOT_RUNNING)
        print('Stopped server: no offers and the existing not-running message.', flush=True)

    def verify_run(self, key, reads):
        write(self.one, 'note.txt', 'There is a red kite beside a canal.')
        kinds = ['text']
        expected = ['note.txt']
        if 'image' in reads:
            Image.new('RGB', (64, 64), 'navy').save(self.one / 'square.png')
            kinds.append('image')
            expected.append('square.png')
        task = self.verb('create', spec=spec(name='Describe fixture', instruction='Describe this item in one short sentence.',
                                            scope={'type': 'kind', 'kinds': kinds}, model={'source': 'lmstudio', 'id': key}))
        self.verb('run', taskId=task['id'])
        result = self.work()
        self.assertEqual((result['done'], result['failed']), (len(expected), 0))
        store = self.store()
        for name in expected:
            path = f'{ONE}/{name}'
            record = store.load(path)
            proposal, = record.pending_proposals()
            self.assertTrue(proposal['text'].strip())
            if name == 'note.txt':
                self.verb('decideProposal', taskId=task['id'], path=path, proposalId=proposal['id'], revision=record._base, action='accept')
        entry = store.load(f'{ONE}/note.txt').machine_entry('description')['active']
        self.assertIn(key, entry['model'])
        print(f'Live proposals: {", ".join(kinds)}. Accepted entry model: {entry["model"]}', flush=True)
        self.assertIn('LM Studio', entry['model'])

    def test_downloaded_model_and_server_states(self):
        if not LOCAL_CLI.is_file():
            self.skipTest('LM Studio CLI is not installed.')
        self.source = task_sources.LMStudioSource()
        with mock.patch.dict(task_models._sources, {'lmstudio': self.source}, clear=True):
            self.check_server()

    def check_server(self):
        before = self.status()
        if before['port'] != PORT:
            self.skipTest(f'LM Studio uses port {before["port"]}; MultiWell uses port {PORT}.')
        if not before['running']:
            self.verify_stopped('multiwell-fixture')
        initial_models = None
        owned_models = set()
        try:
            initial_models = self.loaded()
            if initial_models:
                self.skipTest('LM Studio has pre-existing loaded models. This check preserves their sessions.')
            installed = json.loads(self.cli('ls', '--llm', '--json'))
            small = sorted((row for row in installed if row['type'] == 'llm' and row['sizeBytes'] <= MAX_MODEL_BYTES
                            and 'embed' not in row['modelKey'].lower()), key=lambda row: row['sizeBytes'])
            if not small:
                self.skipTest('Not proven: no small model downloaded.')
            model = small[0]
            key = model['modelKey']
            if not self.status()['running']:
                self.cli('server', 'start', '--port', str(PORT), '--bind', '127.0.0.1')
            self.assertEqual(self.offers(), {'models': [], 'states': {'lmstudio': 'running'}})
            self.assertEqual(self.source.ready(ModelRef('lmstudio', key)), f'{key} is not loaded in LM Studio.')
            print('Running server with no loaded model: no offers and the existing not-loaded message.', flush=True)
            owned_models.add(key)
            self.cli('load', key, '--identifier', key, '--context-length', str(CONTEXT_LENGTH), '--yes')
            self.assertIn(key, self.loaded())
            for kind in ('text', 'document', 'pdf'):
                self.assertIn(key, [offer['id'] for offer in self.offers(kind)['models']])
            offered, = self.offers()['models']
            self.assertEqual(offered['id'], key)
            self.assertEqual(offered['runs'], task_models.THIS_MAC)
            self.assertEqual(bool(model.get('vision')), 'image' in offered['reads'])
            if model.get('vision'):
                self.assertIn(key, [offer['id'] for offer in self.offers('image')['models']])
            self.verify_run(key, offered['reads'])
            if model.get('vision'):
                with self.subTest(state='text-only model'):
                    text_only = next((row for row in small if not row.get('vision')), None)
                    if text_only is None:
                        self.skipTest('No small downloaded text-only model; image refusal is covered offline.')
                    text_key = text_only['modelKey']
                    owned_models.add(text_key)
                    self.cli('load', text_key, '--identifier', text_key, '--context-length', str(CONTEXT_LENGTH), '--yes')
                    self.assertIn(text_key, [offer['id'] for offer in self.offers('text')['models']])
                    self.assertNotIn(text_key, [offer['id'] for offer in self.offers('image')['models']])
        finally:
            try:
                for model in self.loaded() & owned_models:
                    self.cli('unload', model)
                if initial_models is not None:
                    self.assertEqual(self.loaded(), initial_models)
            finally:
                if not before['running'] and self.status()['running']:
                    self.cli('server', 'stop')
            if not before['running']:
                self.verify_stopped('multiwell-fixture')
            self.assertEqual(self.status(), before)
            print('LM Studio server and loaded models restored.', flush=True)


if __name__ == '__main__':
    def terminate(_signal, _frame):
        raise SystemExit(143)

    signal.signal(signal.SIGTERM, terminate)
    unittest.main(verbosity=2)
