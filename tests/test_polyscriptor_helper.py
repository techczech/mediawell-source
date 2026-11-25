"""The Polyscriptor identity helper, through MultiWell's own Settings and Read text path.

The recorded-response tests need no Polyscriptor: a stand-in replies with the
shapes recorded from the stock server at 52524ed1. The live tests are opt-in:

    MULTIWELL_POLYSCRIPTOR_LIVE=http://127.0.0.1:8767       # a stock Polyscriptor on loopback
    MULTIWELL_POLYSCRIPTOR_CHECKPOINT=/abs/a/best_model.pt  # symbols.txt beside it
    MULTIWELL_POLYSCRIPTOR_OTHER_CHECKPOINT=/abs/b/best_model.pt
    MULTIWELL_POLYSCRIPTOR_PAGE=/abs/page.png                # a made-up page model A can read
    MULTIWELL_POLYSCRIPTOR_WORD=мельник                      # a word model A reads on that page

The live tests end by evicting every Polyscriptor slot, so run them against a
Polyscriptor that nobody else is using.
"""
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
from threading import Thread
import time
import unittest
from unittest.mock import patch
from uuid import uuid4

import httpx
from PIL import Image

from rag_worker import polyscriptor as ps
from rag_worker import polyscriptor_helper as helper
from tests.test_polyscriptor import PolyscriptorFixture
from tests.test_task_runner import ONE

ENGINE = helper.ENGINE
FALLBACK = 'Russian (6.92% CER)'
LIVE = os.environ.get('MULTIWELL_POLYSCRIPTOR_LIVE')
ROOT = Path(__file__).resolve().parents[1]


class RecordedPolyscriptor:
    """Stock Polyscriptor 52524ed1 replies, as recorded, for one cookie session."""

    def __init__(self):
        self.session = str(uuid4())
        self.slot = None              # what this session's pool key points at
        self.images, self.jobs = {}, {}
        self.uploads, self.submissions = [], []
        self.lose_slot_during_job = False

    def __call__(self, request):
        path, body = request.url.path, request.content
        if request.headers.get('cookie') not in (None, f'polyscriptor_session={self.session}'):
            return self.reply(403, {'detail': 'Not your job'})
        if path == '/api/engine/load':
            config = json.loads(body)['config']
            model_path = config['custom_model_path']
            self.slot = {'model_path': model_path}
            return self.reply(200, {'success': True, 'load_time_s': 0.41, 'engine_name': ENGINE, 'reused': False,
                                    'pool_key': f'{ENGINE}::{model_path}'})
        if path == '/api/engine/status':
            if self.slot is None:  # the compatibility shim: another client's last-loaded model
                return self.reply(200, {'loaded': True, 'engine_name': ENGINE, 'config': {'model_path': FALLBACK},
                                        'pool_key': None})
            return self.reply(200, {'loaded': True, 'engine_name': ENGINE, 'config': self.slot,
                                    'pool_key': f"{ENGINE}::{self.slot['model_path']}"})
        if path == '/api/engine/unload':
            self.slot = None
            return self.reply(200, {'success': True})
        if path == '/api/image/upload':
            raster = body.split(b'\r\n\r\n', 1)[1].rsplit(b'\r\n--', 1)[0]
            self.uploads.append(raster)
            image_id = str(uuid4())
            self.images[image_id] = raster
            with Image.open(BytesIO(raster)) as picture:
                width, height = picture.size
            return self.reply(200, {'image_id': image_id, 'width': width, 'height': height, 'filename': 'page.jpg'})
        if path == '/api/v1/jobs' and request.method == 'POST':
            submitted = json.loads(body)
            self.submissions.append(submitted)
            job_id = str(uuid4())
            self.jobs[job_id] = 0
            return self.reply(202, {'job_id': job_id, 'status': 'queued', 'queue_position': 1})
        if path.startswith('/api/v1/jobs/'):
            job_id = path.rsplit('/', 1)[1]
            if request.method == 'DELETE':
                return self.reply(200, {'job_id': job_id, 'status': 'cancelled'})
            self.jobs[job_id] += 1
            record = {'job_id': job_id, 'created': 1764079000.0, 'started': 1764079000.1, 'finished': None,
                      'progress': {'current': 0, 'total': 2}, 'engine': ENGINE, 'error': None}
            if self.jobs[job_id] == 1:
                return self.reply(200, record | {'status': 'running'})
            if self.lose_slot_during_job:
                self.slot = None  # an eviction mid-job: the job ran on whatever was left
            return self.reply(200, record | {
                'status': 'done', 'finished': 1764079000.3, 'progress': {'current': 2, 'total': 2},
                'segmentation': {'source': 'hpp', 'num_lines': 2, 'num_regions': 0},
                'lines': [{'index': 0, 'text': 'Старый мельник', 'confidence': 0.985, 'bbox': [0, 6, 160, 40], 'region': 0},
                          {'index': 1, 'text': 'вышел на дорогу', 'confidence': 0.979, 'bbox': [0, 52, 160, 90],
                           'region': 0}]})
        return self.reply(404, {'detail': 'Not Found'})

    def reply(self, status, value):
        return httpx.Response(status, json=value,
                              headers={'set-cookie': f'polyscriptor_session={self.session}; HttpOnly; Max-Age=7200; Path=/; SameSite=lax'})


def checkpoint(folder, content):
    folder.mkdir(parents=True)
    (folder / 'best_model.pt').write_bytes(content)
    (folder / 'symbols.txt').write_text('<ctc>\nа\nб\n')
    return folder / 'best_model.pt'


class HelperJourney(PolyscriptorFixture):
    """MultiWell → helper (real HTTP on loopback) → recorded Polyscriptor."""

    def setUp(self):
        super().setUp()
        folder = Path(os.path.realpath(self.base_path)) / 'operator-model'
        self.checkpoint = checkpoint(folder, b'weights A')
        self.polyscriptor = RecordedPolyscriptor()
        self.upstream = helper.Upstream('http://127.0.0.1:8767', str(self.checkpoint), 'hpp',
                                        transport=httpx.MockTransport(self.polyscriptor), inspect=False)
        self.expected = self.upstream.provision()
        self.addCleanup(self.upstream.close)
        self.helper = helper.Helper(self.upstream, 'crnn-russian', 'Russian (CRNN-CTC)', ['print'], ['Cyrillic'])
        server = helper.serve(self.helper, 0)
        Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.origin = f'http://127.0.0.1:{server.server_port}'
        self.draft = {'label': 'Polyscriptor helper', 'origin': self.origin, 'local': True}

    def connect(self):
        checked = self.settings('check', self.draft)
        model, = checked['models']
        self.assertEqual((model['id'], model['version'], model['ready']),
                         ('crnn-russian', helper.weights_version(helper.checkpoint_files(self.checkpoint)), True))
        return self.settings('save', self.draft | {'id': 'ps-' + 'c' * 32})

    def test_reads_a_page_with_model_and_image_identity(self):
        task = self.task(self.connect())
        run = self.start(task)
        self.assertEqual(self.work(run)['done'], 1, self.result(run).get('reason'))
        self.verb('acceptSample', runId=run)
        active = self.store().load(self.path).machine_entry('read_text')['active']
        self.assertEqual(active['text'], 'Старый мельник\nвышел на дорогу')
        recognition = active['recognition']
        self.assertEqual((recognition['model_id'], recognition['model_version']), ('crnn-russian', self.expected.version))
        # The bytes Polyscriptor received are the raster MultiWell recorded as read.
        upload, = self.polyscriptor.uploads
        self.assertEqual(sha256(upload).hexdigest(), recognition['raster_revision'])
        # The helper names segmentation and its own page; nothing from MultiWell's request reaches Polyscriptor.
        submitted, = self.polyscriptor.submissions
        self.assertEqual(submitted['seg_method'], 'hpp')
        self.assertEqual(set(submitted), {'image_id', 'seg_method', 'engine_config_overrides'})
        # The operator's folder may change after start-up; the helper reads its private copy.
        self.checkpoint.write_bytes(b'weights C')
        self.assertTrue(self.helper.ready())
        self.assertEqual(self.photo.read_bytes(), self.original)

    def test_slot_lost_during_a_job_fails_it_and_later_jobs(self):
        task = self.task(self.connect())
        self.polyscriptor.lose_slot_during_job = True
        run = self.start(task)
        self.assertEqual(self.work(run)['failed'], 1)
        self.assertIn('failed to read', self.result(run)['reason'])
        self.assertIsNone(self.store().load(self.path))
        self.assertFalse(self.helper.ready())
        # Later work stops before any page leaves MultiWell.
        self.polyscriptor.lose_slot_during_job = False
        uploads = len(self.polyscriptor.uploads)
        again = self.start(task)
        self.assertEqual(self.work(again)['failed'], 1)
        self.assertIn('no longer ready', self.result(again)['reason'])
        self.assertEqual(len(self.polyscriptor.uploads), uploads)

    def test_requests_for_another_model_and_a_changed_private_copy_are_refused(self):
        task = self.task(self.connect())
        status, picture = self.helper.upload(self.original, 'image/jpeg')
        self.assertEqual((status, picture['image_sha256']), (200, sha256(self.original).hexdigest()))
        for model_id, version in (('crnn-russian', 'sha256:' + '0' * 64), ('another-model', self.expected.version)):
            status, _ = self.helper.submit({'image_id': picture['image_id'], 'model_id': model_id, 'model_version': version})
            self.assertEqual(status, 409)
        (self.upstream.private / 'best_model.pt').write_bytes(b'weights D')
        run = self.start(task)
        self.assertEqual(self.work(run)['failed'], 1)
        self.assertEqual(self.polyscriptor.submissions, [])
        self.assertIn('checkpoint on disk changed', self.upstream.lost)


@unittest.skipUnless(LIVE, 'Live Polyscriptor helper check needs a stock Polyscriptor on loopback')
class LiveHelper(PolyscriptorFixture):
    """MultiWell → `python -m rag_worker.polyscriptor_helper` → a real, unmodified Polyscriptor."""

    @classmethod
    def setUpClass(cls):
        cls.a = Path(os.environ['MULTIWELL_POLYSCRIPTOR_CHECKPOINT'])
        cls.b = Path(os.environ['MULTIWELL_POLYSCRIPTOR_OTHER_CHECKPOINT'])
        cls.page = Path(os.environ['MULTIWELL_POLYSCRIPTOR_PAGE'])
        cls.word = os.environ['MULTIWELL_POLYSCRIPTOR_WORD']
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 0))
            port = probe.getsockname()[1]
        cls.helper = subprocess.Popen(
            [sys.executable, '-B', '-m', 'rag_worker.polyscriptor_helper', '--polyscriptor', LIVE, '--port', str(port),
             '--checkpoint', str(cls.a), '--model-id', 'crnn-russian', '--model-name', 'Russian (CRNN-CTC)',
             '--material', 'print', '--script', 'Cyrillic'],
            cwd=ROOT, stderr=subprocess.PIPE, text=True)
        line = cls.helper.stderr.readline()
        print(line.strip(), flush=True)
        if 'serving' not in line:
            cls.helper.wait(10)
            raise AssertionError(line + cls.helper.stderr.read())
        cls.helper_origin = f'http://127.0.0.1:{port}'
        cls.version = helper.weights_version(helper.checkpoint_files(cls.a))

    @classmethod
    def tearDownClass(cls):
        cls.helper.terminate()
        cls.helper.wait(20)
        cls.helper.stderr.close()

    def setUp(self):
        super().setUp()
        self.origin = self.helper_origin
        self.draft = {'label': 'Polyscriptor helper', 'origin': self.origin, 'local': True}
        self.photo = self.one / 'made-up-page.png'
        shutil.copyfile(self.page, self.photo)
        self.original = self.photo.read_bytes()
        self.path = f'{ONE}/{self.photo.name}'

    def read_through_multiwell(self, task):
        run = self.start(task)
        settled = self.work(run)
        return run, settled, self.result(run)

    def other_session_read(self, client, raster):
        upload = client.post('/api/image/upload', files={'file': ('page.png', raster, 'image/png')}).json()
        job = client.post('/api/v1/jobs', json={'image_id': upload['image_id'], 'seg_method': 'hpp'}).json()
        while (answer := client.get(f"/api/v1/jobs/{job['job_id']}").json())['status'] in ('queued', 'running'):
            time.sleep(0.2)
        return '\n'.join(line['text'] for line in answer.get('lines', []))

    def test_1_check_connection_and_read_a_page(self):
        models = ps.check('Polyscriptor helper', self.origin, True)['models']
        print('check', json.dumps(models, ensure_ascii=False), flush=True)
        self.assertEqual([(row['id'], row['version'], row['ready']) for row in models],
                         [('crnn-russian', self.version, True)])
        stock = None
        try:
            ps.check('Stock Polyscriptor', LIVE, True)
        except Exception as error:  # noqa: BLE001
            stock = str(error)
        print('stock', stock, flush=True)
        self.assertIn('compatible Polyscriptor', stock)

        self.settings('save', self.draft | {'id': 'ps-' + 'd' * 32})
        row, = self.http.get('/api/desktop/polyscriptor').json()['connections']
        run, settled, result = self.read_through_multiwell(self.task(row))
        self.assertEqual(settled['done'], 1, result.get('reason'))
        self.verb('acceptSample', runId=run)
        active = self.store().load(self.path).machine_entry('read_text')['active']
        recognition = active['recognition']
        print('read', json.dumps({'text': active['text'], **{key: recognition.get(key) for key in (
            'engine', 'model_id', 'model_version', 'raster_revision', 'engine_version')}}, ensure_ascii=False), flush=True)
        self.assertIn(self.word, active['text'])
        self.assertEqual((recognition['model_id'], recognition['model_version']), ('crnn-russian', self.version))
        self.assertEqual(recognition['engine_version'], ps.UPSTREAM_REVISION)
        self.assertTrue(recognition['raster_revision'])
        self.assertEqual(len(recognition['layout']['lines']), 4)
        self.assertEqual(self.photo.read_bytes(), self.original)

    def test_2_another_session_cannot_change_a_reading_or_slip_one_through(self):
        self.settings('save', self.draft | {'id': 'ps-' + 'e' * 32})
        row, = self.http.get('/api/desktop/polyscriptor').json()['connections']
        task = self.task(row)
        _, settled, first = self.read_through_multiwell(task)
        self.assertEqual(settled['done'], 1, first.get('reason'))

        with httpx.Client(base_url=LIVE, trust_env=False, timeout=120) as other:
            loaded = other.post('/api/engine/load', json={'engine_name': ENGINE, 'config': {
                'model_path': '__custom__', 'custom_model_path': str(self.b)}}).json()
            other_text = self.other_session_read(other, self.original)
            print('other session', json.dumps({'pool_key': loaded['pool_key'].rsplit('/', 2)[-2:],
                                               'text': other_text}, ensure_ascii=False), flush=True)
            self.assertNotEqual(other_text, first['result']['text'])

            _, settled, second = self.read_through_multiwell(task)
            print('after other load', json.dumps({'text': second['result']['text'],
                  'model_version': second['result']['recognition']['model_version']}, ensure_ascii=False), flush=True)
            self.assertEqual(settled['done'], 1, second.get('reason'))
            self.assertEqual(second['result']['text'], first['result']['text'])
            self.assertEqual(second['result']['recognition']['model_version'], self.version)

            # Unload everything, then load model B: a session without a slot now falls back to B.
            self.assertEqual(other.post('/api/admin/evict-all').status_code, 200)
            other.post('/api/engine/load', json={'engine_name': ENGINE, 'config': {
                'model_path': '__custom__', 'custom_model_path': str(self.b)}}).raise_for_status()
            _, settled, third = self.read_through_multiwell(task)
            print('after evict', json.dumps({'failed': settled['failed'], 'reason': third.get('reason')}), flush=True)
            self.assertEqual(settled['failed'], 1)
            self.assertIsNone(third.get('result'))
            models = ps.check('Polyscriptor helper', self.origin, True)['models']
            print('check after evict', json.dumps([(m['id'], m['ready']) for m in models]), flush=True)
            self.assertEqual([m['ready'] for m in models], [False])
            other.post('/api/engine/unload')
        self.assertEqual(self.photo.read_bytes(), self.original)


if __name__ == '__main__':
    unittest.main()
