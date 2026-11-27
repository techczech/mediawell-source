"""The Polyscriptor identity helper, through MultiWell's own Settings and Read text path.

`HelperReplay` needs no Polyscriptor: it replays replies recorded from the
helper's own Polyscriptor 52524ed1 child on 25 November 2026
(`tests/fixtures/polyscriptor-52524ed1-crnn.json`, recorder in the design
note), changing only identifiers, the checkpoint path and, where a test says
so, one field. The live tests are opt-in and start the real thing:

    MULTIWELL_POLYSCRIPTOR_LIVE=1
    MULTIWELL_POLYSCRIPTOR_CHECKOUT=/abs/polyscriptor     # unmodified, at 52524ed1
    MULTIWELL_POLYSCRIPTOR_PYTHON=/abs/venv/bin/python    # Polyscriptor's environment
    MULTIWELL_POLYSCRIPTOR_CHECKPOINT=/abs/a/best_model.pt  # symbols.txt beside it
    MULTIWELL_POLYSCRIPTOR_PAGE=/abs/page.png              # a made-up page the model reads
    MULTIWELL_POLYSCRIPTOR_WORD=мельник                    # a word it reads on that page
    MULTIWELL_POLYSCRIPTOR_STATE=/abs/state                # private folder, short path
    MULTIWELL_POLYSCRIPTOR_OLDER=/abs/clone                # optional: a clone at another revision
"""
from copy import deepcopy
from hashlib import sha256
import importlib.util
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
from types import SimpleNamespace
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
ROOT = Path(__file__).resolve().parents[1]
RECORDED = json.loads((ROOT / 'tests/fixtures/polyscriptor-52524ed1-crnn.json').read_text())
# The slotless status reply recorded in live-check-2026-11-25.md: another client's model.
FALLBACK = {'loaded': True, 'engine_name': ENGINE, 'config': {'model_path': 'Russian (6.92% CER)'}, 'pool_key': None}
LIVE = os.environ.get('MULTIWELL_POLYSCRIPTOR_LIVE')


def recorded(method, route_start, status=None):
    for call in RECORDED['calls']:
        if call['method'] == method and call['route'].startswith(route_start) \
                and (status is None or call['body'].get('status') == status):
            return deepcopy(call['body'])
    raise KeyError((method, route_start, status))


class ReplayedPolyscriptor:
    """Replies recorded from Polyscriptor 52524ed1, for one cookie session."""

    def __init__(self):
        self.session = str(uuid4())
        self.slot = None
        self.loads, self.uploads, self.submissions, self.polls = 0, [], [], {}
        self.uploads_folder = None
        self.lose_slot_during_job = False
        self.done = {}  # fields of the recorded "done" reply to replace

    def __call__(self, request):
        path = request.url.path
        if request.headers.get('cookie') not in (None, f'polyscriptor_session={self.session}'):
            return self.reply(403, {'detail': 'Not your job'})
        if path == '/api/engine/load':
            checkpoint = json.loads(request.content)['config']['custom_model_path']
            self.slot, self.loads = checkpoint, self.loads + 1
            return self.reply(200, self.fill(recorded('POST', '/api/engine/load')))
        if path == '/api/engine/status':
            return self.reply(200, FALLBACK if self.slot is None else self.fill(recorded('GET', '/api/engine/status')))
        if path == '/api/image/upload':
            raster = request.content.split(b'\r\n\r\n', 1)[1].rsplit(b'\r\n--', 1)[0]
            self.uploads.append(raster)
            with Image.open(BytesIO(raster)) as picture:
                width, height = picture.size
            if self.uploads_folder is not None:  # the real server writes every upload to UPLOAD_DIR
                (self.uploads_folder / f'{uuid4()}.jpg').write_bytes(raster)
            return self.reply(200, recorded('POST', '/api/image/upload') | {
                'image_id': str(uuid4()), 'width': width, 'height': height})
        if path == '/api/v1/jobs' and request.method == 'POST':
            self.submissions.append(json.loads(request.content))
            job_id = str(uuid4())
            self.polls[job_id] = 0
            return self.reply(202, recorded('POST', '/api/v1/jobs') | {'job_id': job_id})
        if path.startswith('/api/v1/jobs/'):
            job_id = path.rsplit('/', 1)[1]
            if request.method == 'DELETE':
                return self.reply(200, {'job_id': job_id, 'status': 'cancelled'})
            self.polls[job_id] += 1
            if self.polls[job_id] == 1:
                return self.reply(200, recorded('GET', '/api/v1/jobs/', 'running') | {'job_id': job_id})
            if self.lose_slot_during_job:
                self.slot = None  # evicted while the job ran: it ran on whatever was left
            return self.reply(200, recorded('GET', '/api/v1/jobs/', 'done') | {'job_id': job_id} | self.done)
        return self.reply(404, {'detail': 'Not Found'})

    def fill(self, body):
        return json.loads(json.dumps(body).replace(RECORDED['checkpoint_placeholder'], self.slot))

    def reply(self, status, value):
        return httpx.Response(status, json=value, headers={
            'set-cookie': f'polyscriptor_session={self.session}; HttpOnly; Max-Age=7200; Path=/; SameSite=lax'})


def checkpoint(folder, content):
    folder.mkdir(parents=True)
    (folder / 'best_model.pt').write_bytes(content)
    (folder / 'symbols.txt').write_text('<ctc>\nа\nб\n')
    return folder / 'best_model.pt'


def recorded_lines():
    return recorded('GET', '/api/v1/jobs/', 'done')['lines']


class HelperReplay(PolyscriptorFixture):
    """MultiWell → helper (real HTTP on loopback) → replayed Polyscriptor replies."""

    def setUp(self):
        super().setUp()
        self.private = Path(os.path.realpath(self.base_path))
        self.checkpoint = checkpoint(self.private / 'operator-model', b'weights A')
        Image.new('RGB', (1000, 400), 'white').save(self.photo)  # the recorded page's size
        self.original = self.photo.read_bytes()
        self.polyscriptor, self.upstream = self.upstream_for()
        self.helper = helper.Helper(self.upstream, 'crnn-russian', 'Russian (CRNN-CTC)', ['print'], ['Cyrillic'])
        server = helper.serve(self.helper, 0)
        Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.origin = f'http://127.0.0.1:{server.server_port}'
        self.draft = {'label': 'Polyscriptor helper', 'origin': self.origin}

    def upstream_for(self, pages_per_child=helper.PAGES_PER_CHILD, **options):
        polyscriptor = ReplayedPolyscriptor()
        upstream = helper.Upstream(None, None, str(self.checkpoint), 'hpp', str(self.private / f'state-{uuid4().hex[:6]}'),
                                   transport=httpx.MockTransport(polyscriptor), pages_per_child=pages_per_child,
                                   **options)
        upstream.provision()
        polyscriptor.uploads_folder = upstream.uploads
        self.addCleanup(upstream.close)
        return polyscriptor, upstream

    def connect(self):
        model, = self.settings('check', self.draft)['models']
        self.assertEqual((model['id'], model['version'], model['ready']),
                         ('crnn-russian', helper.weights_version(helper.checkpoint_files(self.checkpoint)), True))
        return self.settings('save', self.draft | {'id': 'ps-' + 'c' * 32})

    def read(self, task):
        run = self.start_confirmed(task)
        return run, self.work(run), self.result(run)

    def test_reads_a_page_with_model_and_image_identity(self):
        task = self.task(self.connect())
        run, settled, result = self.read(task)
        self.assertEqual(settled['done'], 1, result.get('reason'))
        self.read_in_review(task)
        active = self.store().load(self.path).machine_entry('read_text')['active']
        self.assertEqual(active['text'], '\n'.join(line['text'] for line in recorded_lines()))
        recognition = active['recognition']
        self.assertEqual((recognition['model_id'], recognition['model_version']), ('crnn-russian', self.upstream.expected.version))
        upload = self.polyscriptor.uploads[-1]     # the page run's upload, read for Review
        self.assertEqual(sha256(upload).hexdigest(), recognition['raster_revision'])
        submitted = self.polyscriptor.submissions[-1]
        self.assertEqual(submitted, {'image_id': submitted['image_id'], 'seg_method': 'hpp', 'engine_config_overrides': {}})
        self.assertEqual(list(self.upstream.uploads.iterdir()), [])  # the page Polyscriptor wrote is gone
        self.checkpoint.write_bytes(b'weights C')  # the operator's folder may change; the helper reads its copy
        self.assertTrue(self.helper.ready())
        self.assertEqual(self.photo.read_bytes(), self.original)

    def test_slot_lost_during_a_job_fails_it_and_latches_not_ready(self):
        task = self.task(self.connect())
        self.polyscriptor.lose_slot_during_job = True
        _, settled, result = self.read(task)
        self.assertEqual(settled['failed'], 1)
        self.assertIn('failed to read', result['reason'])
        self.assertIsNone(self.store().load(self.path))
        self.assertFalse(self.helper.ready())
        self.polyscriptor.lose_slot_during_job = False
        uploads = len(self.polyscriptor.uploads)
        _, settled, result = self.read(task)
        self.assertEqual(settled['failed'], 1)
        self.assertIn('no longer ready', result['reason'])
        self.assertEqual(len(self.polyscriptor.uploads), uploads)

    def test_requests_for_another_model_and_a_changed_private_copy_are_refused(self):
        task = self.task(self.connect())
        status, picture = self.helper.upload(self.original, 'image/jpeg')
        self.assertEqual((status, picture['image_sha256']), (200, sha256(self.original).hexdigest()))
        for model_id, version in (('crnn-russian', 'sha256:' + '0' * 64), ('another-model', self.upstream.expected.version)):
            status, _ = self.helper.submit({'image_id': picture['image_id'], 'model_id': model_id, 'model_version': version})
            self.assertEqual(status, 409)
        (self.upstream.files[0]).write_bytes(b'weights D')
        _, settled, _ = self.read(task)
        self.assertEqual(settled['failed'], 1)
        self.assertEqual(self.polyscriptor.submissions, [])
        self.assertIn('checkpoint on disk changed', self.upstream.lost)

    def test_failed_line_signatures_refuse_the_reading(self):
        # From the source: PyLaia's inference error is ("", 0.0); the wrapper's is "[Error: …]" or
        # "[Model not loaded]" with 0.0; a successful blank line is also ("", 0.0). Readable text,
        # brackets included, has a confidence above zero.
        good = {'index': 0, 'text': '[sic] Старый мельник', 'confidence': 0.91, 'bbox': [0, 60, 1000, 105], 'region': 0}
        cases = {'inference error or blank line': {'text': '', 'confidence': 0.0},
                 'wrapper error': {'text': '[Error: CUDA out of memory]', 'confidence': 0.0},
                 'model not loaded': {'text': '[Model not loaded]', 'confidence': 0.0},
                 'no confidence': {'text': 'Старый', 'confidence': None}}
        for name, change in cases.items():
            self.assertEqual(helper.failed_lines([good, good | change | {'index': 1}]), [good | change | {'index': 1}], name)
        self.assertEqual(helper.failed_lines([good]), [])

        task = self.task(self.connect())
        for name, change in cases.items():
            with self.subTest(name):
                lines = recorded_lines()
                lines[1] |= change
                self.polyscriptor.done = {'lines': lines}
                _, settled, result = self.read(task)
                self.assertEqual(settled['failed'], 1)
                self.assertIsNone(result.get('result'))
                self.assertIsNone(self.store().load(self.path))
                self.assertTrue(self.helper.ready())  # one bad page does not strand the model
        lines = recorded_lines()
        lines[0] |= {'text': '[sic] ' + lines[0]['text']}
        self.polyscriptor.done = {'lines': lines}
        _, settled, result = self.read(task)
        self.assertEqual(settled['done'], 1, result.get('reason'))
        self.assertTrue(result['result']['text'].startswith('[sic] '))

    def test_engine_or_segmentation_mismatch_latches_not_ready(self):
        task = self.task(self.connect())
        for change in ({'engine': 'Kraken'}, {'segmentation': {'source': 'kraken', 'num_lines': 4, 'num_regions': 0}}):
            with self.subTest(change=change):
                self.polyscriptor.done = change
                _, settled, result = self.read(task)
                self.assertEqual(settled['failed'], 1)
                self.assertFalse(self.helper.ready())
                self.assertIn('another engine or segmentation', self.upstream.lost)
                self.upstream.lost, self.polyscriptor.done = None, {}  # restart the helper, in effect

    def test_lost_session_changed_config_or_stopped_child_latch_not_ready(self):
        for name in ('session', 'config', 'child'):
            with self.subTest(name):
                polyscriptor, upstream = self.upstream_for()
                if name == 'session':
                    polyscriptor.session = str(uuid4())  # Polyscriptor restarted or expired the session
                    polyscriptor.slot = str(upstream.files[0])
                    with self.assertRaises(helper.Refused):
                        upstream.verify()
                    self.assertTrue(upstream.lost)
                    continue
                if name == 'config':
                    real = polyscriptor.fill
                    polyscriptor.fill = lambda body: real(body) | ({'config': body['config'] | {'enable_spaces': False}}
                                                                   if 'config' in body else {})
                else:
                    upstream.child = SimpleNamespace(poll=lambda: -9, pid=0)
                with self.assertRaises(helper.Refused):
                    upstream.verify()
                self.assertTrue(upstream.lost)

    def test_restart_after_the_page_bound_reloads_between_jobs(self):
        self.polyscriptor, self.upstream = self.upstream_for(pages_per_child=2)
        self.helper.upstream = self.upstream
        task = self.task(self.connect())
        for _ in range(3):
            _, settled, result = self.read(task)
            self.assertEqual(settled['done'], 1, result.get('reason'))
        self.assertEqual(self.polyscriptor.loads, 2)  # start-up, then once after the second page
        self.assertEqual(self.upstream.admitted, 1)
        self.assertTrue(self.helper.ready())

    def use(self, **options):
        self.polyscriptor, self.upstream = self.upstream_for(**options)
        self.helper.upstream = self.upstream
        return self.task(self.connect())

    def test_rejected_readings_rotate_at_the_bound(self):
        task = self.use(pages_per_child=2)
        lines = recorded_lines()
        lines[1] |= {'text': '[Error: boom]', 'confidence': 0.0}
        self.polyscriptor.done = {'lines': lines}
        for _ in range(3):
            _, settled, _ = self.read(task)
            self.assertEqual(settled['failed'], 1)
        print('rejected readings: loads', self.polyscriptor.loads, 'admitted', self.upstream.admitted, flush=True)
        self.assertEqual((self.polyscriptor.loads, self.upstream.admitted), (2, 1))
        self.assertTrue(self.helper.ready())

    def test_abandoned_upload_does_not_block_rotation(self):
        task = self.use(pages_per_child=2)
        status, _ = self.helper.upload(self.original, 'image/jpeg')  # never submitted
        self.assertEqual(status, 200)
        with patch.object(helper, 'PICTURE_SECONDS', 0):
            _, settled, result = self.read(task)
        self.assertEqual(settled['done'], 1, result.get('reason'))
        print('abandoned upload: loads', self.polyscriptor.loads, 'pictures', len(self.helper.pictures),
              'files', list(self.upstream.uploads.iterdir()), flush=True)
        self.assertEqual((self.polyscriptor.loads, self.helper.pictures), (2, {}))
        self.assertEqual(list(self.upstream.uploads.iterdir()), [])

    def test_failed_restart_settles_the_job_failed_and_the_worker_keeps_answering(self):
        task = self.use(pages_per_child=1)

        def stuck(timeout=None):
            raise subprocess.TimeoutExpired('polyscriptor', timeout)
        self.upstream.child = SimpleNamespace(pid=2 ** 22, poll=lambda: None, wait=stuck)
        with patch.object(helper.os, 'killpg') as signalled:
            _, settled, result = self.read(task)
        self.assertEqual(settled['failed'], 1)
        self.assertIsNone(self.store().load(self.path))
        self.assertEqual(signalled.call_count, 2)  # TERM then KILL to our own child, then gave up
        engines = httpx.get(self.origin + '/api/engines', trust_env=False).json()
        status, _ = self.helper.submit({'image_id': 'x', 'model_id': 'crnn-russian',
                                        'model_version': self.upstream.expected.version})
        print('failed restart:', self.upstream.lost, '| worker alive', self.helper.worker.is_alive(),
              '| ready', engines['models'][0]['ready'], '| submit', status, flush=True)
        self.assertTrue(self.helper.worker.is_alive())
        self.assertEqual((engines['models'][0]['ready'], status), (False, 409))

    def test_changed_checkout_refuses_rotation_and_runs_nothing(self):
        reported = {'revision': helper.UPSTREAM_REVISION}
        task = self.use(pages_per_child=1, revision_of=lambda _: reported['revision'])
        reported['revision'] = '0' * 40
        _, settled, _ = self.read(task)
        print('changed checkout:', self.upstream.lost, '| loads', self.polyscriptor.loads, flush=True)
        self.assertEqual(settled['failed'], 1)
        self.assertEqual(self.polyscriptor.loads, 1)  # no second load: nothing ran in a new child
        self.assertIn('checkout changed', self.upstream.lost)

    def test_zero_lines_is_not_an_empty_complete_reading(self):
        task = self.task(self.connect())
        self.polyscriptor.done = {'lines': [], 'segmentation': {'source': 'hpp', 'num_lines': 0, 'num_regions': 0}}
        _, settled, result = self.read(task)
        print('zero lines:', settled['failed'], result.get('reason'), flush=True)
        self.assertEqual(settled['failed'], 1)
        self.assertIsNone(result.get('result'))
        self.assertIsNone(self.store().load(self.path))
        self.assertTrue(self.helper.ready())

    def test_clear_stale_removes_only_a_killed_helpers_folder(self):
        state = self.private / 'stale-state'
        state.mkdir(mode=0o700)
        dead = subprocess.Popen([sys.executable, '-c', 'pass'])
        dead.wait()
        # An unrelated live process now holds the PID recorded as the dead helper's child.
        unrelated = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'], start_new_session=True)
        self.addCleanup(unrelated.wait)
        self.addCleanup(unrelated.kill)
        for name, pid, child in (('run-dead', dead.pid, unrelated.pid), ('run-live', os.getpid(), None)):
            (state / name).mkdir()
            (state / name / 'owner.json').write_text(json.dumps({'helper': pid, 'child': child}))
        self.assertEqual(helper.clear_stale(state), ['run-dead'])
        self.assertEqual([item.name for item in state.iterdir()], ['run-live'])
        time.sleep(0.5)
        print('stale cleanup: unrelated process still running', unrelated.poll() is None, flush=True)
        self.assertIsNone(unrelated.poll())

    def test_launcher_leaves_one_engine_private_uploads_and_no_expiry(self):
        spec = importlib.util.spec_from_file_location('launcher', helper.LAUNCHER)
        launcher = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(launcher)
        server = SimpleNamespace(UPLOAD_DIR=Path('web/uploads'), _load_startup_config=lambda: {'default_engine': 'OpenWebUI'},
                                 _SLOT_IDLE_TTL_SECONDS=6 * 3600, _SESSION_TTL_SECONDS=7200,
                                 _ENGINE_FACTORY={ENGINE: 1, 'OpenWebUI': 2, 'Commercial APIs': 3, 'Qwen3-VL': 4})
        self.assertEqual(launcher.configure(server, ENGINE, '/private/uploads'), [ENGINE])
        self.assertEqual((server.UPLOAD_DIR, server._load_startup_config()), (Path('/private/uploads'), {}))
        self.assertGreater(min(server._SLOT_IDLE_TTL_SECONDS, server._SESSION_TTL_SECONDS), 10 * 365 * 86400)


def _env(name):
    return os.environ[f'MULTIWELL_POLYSCRIPTOR_{name}']


@unittest.skipUnless(LIVE, 'Live Polyscriptor helper check needs an unmodified Polyscriptor checkout')
class LiveHelper(PolyscriptorFixture):
    """MultiWell → `python -m rag_worker.polyscriptor_helper` → its own Polyscriptor child."""

    @classmethod
    def command(cls, port, **changes):
        options = {'--polyscriptor-checkout': _env('CHECKOUT'), '--polyscriptor-python': _env('PYTHON'),
                   '--checkpoint': _env('CHECKPOINT'), '--state-dir': _env('STATE'), '--port': str(port),
                   '--model-id': 'crnn-russian', '--model-name': 'Russian (CRNN-CTC)', '--pages-per-child': '2'} | changes
        return [sys.executable, '-B', '-m', 'rag_worker.polyscriptor_helper',
                *[part for pair in options.items() for part in pair], '--material', 'print']

    @classmethod
    def setUpClass(cls):
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 0))
            cls.port = probe.getsockname()[1]
        cls.helper = subprocess.Popen(cls.command(cls.port), cwd=ROOT, stderr=subprocess.PIPE, text=True)
        line = cls.helper.stderr.readline()
        print(line.strip(), flush=True)
        if 'serving' not in line:
            cls.helper.wait(10)
            raise AssertionError(line + cls.helper.stderr.read())
        cls.helper_origin = f'http://127.0.0.1:{cls.port}'
        cls.version = helper.weights_version(helper.checkpoint_files(Path(_env('CHECKPOINT'))))
        cls.run_folder, = Path(_env('STATE')).glob(f'run-{cls.helper.pid}-*')

    @classmethod
    def tearDownClass(cls):
        cls.helper.terminate()
        cls.helper.wait(30)
        cls.helper.stderr.close()

    def setUp(self):
        super().setUp()
        self.origin = self.helper_origin
        self.draft = {'label': 'Polyscriptor helper', 'origin': self.origin}
        self.photo = self.one / 'made-up-page.png'
        shutil.copyfile(_env('PAGE'), self.photo)
        self.original = self.photo.read_bytes()
        self.path = f'{ONE}/{self.photo.name}'

    def child(self):
        return json.loads((self.run_folder / 'owner.json').read_text())['child']

    def read(self):
        self.settings('save', self.draft | {'id': 'ps-' + uuid4().hex})
        row = self.http.get('/api/desktop/polyscriptor').json()['connections'][-1]
        self.live_task = self.task(row)
        run = self.start_confirmed(self.live_task)
        return run, self.work(run), self.result(run)

    def test_0_start_up_refusals(self):
        older = os.environ.get('MULTIWELL_POLYSCRIPTOR_OLDER')
        snapshot = next(Path(_env('CHECKPOINT')).parents[2].glob('hf-home/hub/models--*/snapshots/*/best_model.pt'))
        cases = [('not a Polyscriptor checkout', {'--polyscriptor-checkout': str(ROOT)}),
                 ('checkpoint through a link', {'--checkpoint': str(snapshot)})]
        if older:
            cases.append(('untested revision', {'--polyscriptor-checkout': older}))
        for name, change in cases:
            refused = subprocess.run(self.command(self.port + 1, **change), cwd=ROOT, capture_output=True, text=True,
                                     timeout=120)
            print('refusal', name, refused.returncode, refused.stderr.strip(), flush=True)
            self.assertEqual(refused.returncode, 2)

    def test_1_check_connection_and_read_a_page(self):
        models = ps.check('Polyscriptor helper', self.origin)['models']
        print('check', json.dumps(models, ensure_ascii=False), flush=True)
        self.assertEqual([(row['id'], row['version'], row['ready']) for row in models], [('crnn-russian', self.version, True)])
        run, settled, result = self.read()
        self.assertEqual(settled['done'], 1, result.get('reason'))
        self.read_in_review(self.live_task)
        active = self.store().load(self.path).machine_entry('read_text')['active']
        recognition = active['recognition']
        print('read', json.dumps({'text': active['text'], **{key: recognition.get(key) for key in (
            'engine', 'model_id', 'model_version', 'raster_revision', 'engine_version')}}, ensure_ascii=False), flush=True)
        self.assertIn(_env('WORD'), active['text'])
        self.assertEqual((recognition['model_id'], recognition['model_version']), ('crnn-russian', self.version))
        self.assertEqual(len(recognition['layout']['lines']), 4)
        self.assertEqual(list((self.run_folder / 'uploads').iterdir()), [])
        self.assertEqual(self.photo.read_bytes(), self.original)

    def test_2_child_has_no_route_off_the_mac_no_tcp_and_no_hosted_engine(self):
        child = self.child()
        tcp = subprocess.run(['/usr/sbin/lsof', '-nP', '-a', '-p', str(child), '-iTCP'], capture_output=True, text=True)
        print('child tcp sockets', repr(tcp.stdout.strip()), flush=True)
        self.assertEqual(tcp.stdout.strip(), '')
        print('run folder mode', oct(self.run_folder.stat().st_mode & 0o777), flush=True)
        self.assertEqual(self.run_folder.stat().st_mode & 0o077, 0)

        # Inside the sandbox the probe tries a public address, a loopback listener and a name lookup.
        # The unsandboxed control tries only the loopback listener: nothing here leaves the Mac.
        probe = ('import socket,sys\n'
                 'targets = [("127.0.0.1", int(sys.argv[1]))] + ([("1.1.1.1", 443)] if sys.argv[2] == "all" else [])\n'
                 'for target in targets:\n'
                 '    try: socket.create_connection(target, timeout=5).close(); print(target, "connected")\n'
                 '    except OSError as error: print(target, "refused", type(error).__name__, error.errno)\n'
                 'if sys.argv[2] == "all":\n'
                 '    try: socket.getaddrinfo("example.com", 443); print("dns resolved")\n'
                 '    except OSError as error: print("dns refused", type(error).__name__)\n')
        home = str(self.run_folder / 'home')
        command, env = helper.sandboxed(home, [_env('PYTHON'), '-I', '-c', probe, str(self.port), 'all'])
        inside = subprocess.run(command, env=env, capture_output=True, text=True, timeout=60).stdout
        outside = subprocess.run([_env('PYTHON'), '-I', '-c', probe, str(self.port), 'loopback'], capture_output=True,
                                 text=True, timeout=60).stdout
        print('sandboxed probe', inside.strip().replace('\n', ' | '), flush=True)
        print('unsandboxed probe', outside.strip().replace('\n', ' | '), flush=True)
        self.assertIn(f"('127.0.0.1', {self.port}) connected", outside)
        self.assertNotIn('connected', inside)
        self.assertIn("('1.1.1.1', 443) refused PermissionError", inside)
        self.assertIn('dns refused', inside)

        with httpx.Client(transport=httpx.HTTPTransport(uds=str(self.run_folder / 's')), base_url='http://127.0.0.1',
                          trust_env=False, timeout=60) as other:
            for engine, config in (('OpenWebUI', {'api_key': 'not-a-key', 'model': 'x'}),
                                   ('Commercial APIs', {'provider': 'openai', 'api_key': 'not-a-key', 'model': 'x'})):
                answer = other.post('/api/engine/load', json={'engine_name': engine, 'config': config})
                print('hosted load', engine, answer.status_code, answer.text[:120], flush=True)
                self.assertNotEqual(answer.status_code, 200)
        models = ps.check('Polyscriptor helper', self.origin)['models']
        self.assertEqual([m['ready'] for m in models], [True])

    def test_3_uploads_are_private_and_removed_and_the_child_restarts_after_the_bound(self):
        raster = Path(_env('PAGE')).read_bytes()
        self.__class__.started_child = self.child()
        with httpx.Client(base_url=self.origin, trust_env=False, timeout=60) as client:
            picture = client.post('/api/image/upload', files={'file': ('page.png', raster, 'image/png')}).json()
            written = list((self.run_folder / 'uploads').iterdir())
            print('upload', picture['image_sha256'] == sha256(raster).hexdigest(),
                  [oct(item.stat().st_mode & 0o777) for item in written], flush=True)
            self.assertEqual([item.stat().st_mode & 0o077 for item in written], [0])
            job = client.post('/api/v1/jobs', json={'image_id': picture['image_id'], 'model_id': 'crnn-russian',
                                                    'model_version': self.version}).json()
            while (answer := client.get(f"/api/v1/jobs/{job['job_id']}").json())['status'] in ('queued', 'running'):
                time.sleep(0.2)
            self.assertEqual(answer['status'], 'done')
            self.assertEqual(list((self.run_folder / 'uploads').iterdir()), [])
        # That was the second page with --pages-per-child 2: the helper restarted its child before
        # reporting it done, so the next page runs in a fresh Polyscriptor.
        after = self.child()
        before = self.started_child
        self.assertNotEqual(before, after)
        run, settled, result = self.read()
        print('restart', before, '->', after, json.dumps({'text': result['result']['text'][:30],
              'model_version': result['result']['recognition']['model_version']}, ensure_ascii=False), flush=True)
        self.assertEqual(settled['done'], 1, result.get('reason'))
        self.assertEqual(result['result']['recognition']['model_version'], self.version)
        self.assertIn(_env('WORD'), result['result']['text'])


if __name__ == '__main__':
    unittest.main()
