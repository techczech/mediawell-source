"""Settings and Read text task journeys against a synthetic HTTP server."""
from contextlib import contextmanager
from email import policy
from email.parser import BytesParser
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
import json
import os
import socket
import subprocess
import sys
from threading import Event, Thread
from unittest import skipUnless
from unittest.mock import patch
from uuid import UUID

from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from rag_worker import desktop_jobs
from rag_worker import polyscriptor as ps
from rag_worker.task_models import LEAVES, ModelRef
from rag_worker.task_store import TaskError
from tests.test_task_runner import Base, ONE, spec

BASE = '/api/desktop/polyscriptor'
IMAGE = str(UUID(int=1))
JOB = str(UUID(int=2))
MODEL = {'id': 'slavonic', 'version': 'checkpoint-1'}
OFFER = MODEL | {'name': 'Church Slavonic', 'engine': 'CRNN-CTC (PyLaia-inspired)', 'execution': 'local',
                 'accepts': ['page_image'], 'formats': ['structured'], 'material': ['handwriting'], 'ready': True}
JOB_PATH = '/api/v1/jobs/' + JOB


@contextmanager
def fake_server(offer=OFFER, first_line="Amber lighthouse", *, on_reply=None):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def reply(self, status, value, **headers):
            raw = json.dumps(value).encode()
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(raw)))
            for name, content in headers.items():
                self.send_header(name, content)
            self.end_headers()
            self.wfile.write(raw)
            if on_reply is not None:
                on_reply(offer['id'], self.command, self.path, status)

        def do_GET(self):
            server.requests.append(('GET', self.path))
            if self.path == '/api/engines':
                server.inventory_keys.append(self.headers.get('X-API-Key'))
                if server.mode == 'redirect':
                    self.reply(302, {}, Location='/not-a-protocol-route')
                elif server.mode == 'upstream':
                    self.reply(200, [{'name': OFFER['engine'], 'available': True}])
                else:
                    models = server.models
                    self.reply(200, {'protocol': 'multiwell-polyscriptor-1', 'revision': ps.UPSTREAM_REVISION,
                                     'models': models}, **{'Set-Cookie': 'polyscriptor_session=fixture; Path=/'})
            elif self.path == JOB_PATH:
                server.polled.set()
                if server.before_poll:
                    server.before_poll()
                if server.mode == 'redirect-poll':
                    self.reply(307, {}, Location='/unsolicited?marker=private-fixture')
                    return
                if server.mode == 'gone':
                    self.connection.close()
                    return
                status = {'queued': 'running', 'error': 'error'}.get(server.mode, 'done')
                self.reply(200, {'job_id': JOB, 'image_id': IMAGE,
                                 'image_sha256': '0' * 64 if server.mode == 'wrong-image' else server.raster_sha256,
                                 'status': status, 'engine': offer['engine'],
                                 'model_id': 'another-model' if server.mode == 'mismatch' else offer['id'],
                                 'model_version': offer['version'], 'error': 'private provider error',
                                 'lines': [{'index': 1, 'region': 0, 'text': 'Paper boat', 'bbox': [2, 22, 90, 40]},
                                           {'index': 0, 'region': 0, 'text': first_line,
                                            'bbox': [2, 2, 110, 20], 'confidence': 0.8}]})
            else:
                self.reply(404, {})

        def do_POST(self):
            data = self.rfile.read(int(self.headers['Content-Length']))
            server.requests.append(('POST', self.path))
            if self.headers.get('Cookie') != 'polyscriptor_session=fixture':
                self.reply(403, {})
            elif self.path == '/api/image/upload':
                content_type = self.headers['Content-Type']
                server.uploads.append((content_type, data))
                form = BytesParser(policy=policy.default).parsebytes(f'Content-Type: {content_type}\r\n\r\n'.encode() + data)
                raw = next(form.iter_parts()).get_payload(decode=True)
                server.raster_sha256 = sha256(raw).hexdigest()
                with Image.open(BytesIO(raw)) as raster:
                    width, height = raster.size
                self.reply(200, {'image_id': IMAGE, 'width': width, 'height': height})
            elif self.path == '/api/v1/jobs':
                server.submissions.append(json.loads(data))
                if server.mode == 'reject-job':
                    self.reply(422, {'error': 'private provider error'})
                elif server.mode == 'missing-job':
                    self.reply(202, {'status': 'queued'})
                elif server.mode == 'unsolicited':
                    self.reply(202, {'job_id': JOB, 'status': 'queued', 'result_url': '/unsolicited?marker=private-fixture'})
                else:
                    self.reply(202, {'job_id': JOB, 'status': 'queued'})
            else:
                self.reply(404, {})

        def do_DELETE(self):
            server.requests.append(('DELETE', self.path))
            if server.cancel_needs_cookie and self.headers.get('Cookie') != 'polyscriptor_session=fixture':
                self.reply(403, {})
                return
            self.reply(200, {'job_id': JOB, 'status': server.cancel_status})

    with ThreadingHTTPServer(('127.0.0.1', 0), Handler) as server:
        server.mode = 'success'
        server.models = [offer]
        server.requests, server.uploads, server.submissions, server.inventory_keys = [], [], [], []
        server.polled = Event()
        server.raster_sha256 = None
        server.before_poll = None
        server.cancel_needs_cookie = False
        server.cancel_status = 'cancelled'
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server, f'http://127.0.0.1:{server.server_port}'
        finally:
            server.shutdown()
            thread.join()


class PolyscriptorFixture(Base):
    def setUp(self):
        super().setUp()
        root = self.base_path / 'settings'
        self.enterContext(patch.object(ps, 'DATA', root))
        self.enterContext(patch.object(ps, 'DESKTOP', False))
        # Importing the desktop controller creates its data directory.
        with patch.object(desktop_jobs, 'DATA', root):
            from rag_worker.desktop_api import router
        app = FastAPI()
        app.include_router(router)
        self.http = self.enterContext(TestClient(app))
        self.server, self.origin = self.enterContext(fake_server())
        self.photo = self.one / 'private-original.jpg'
        Image.new('RGB', (160, 100), 'white').save(self.photo)
        self.original = self.photo.read_bytes()
        self.path = f'{ONE}/{self.photo.name}'
        self.draft = {'label': 'Reading desk', 'origin': self.origin, 'local': True}

    def settings(self, action, body, expected=200):
        response = self.http.post(f'{BASE}/{action}', json=body)
        self.assertEqual(response.status_code, expected, response.text)
        return response.json()

    def add(self):
        checked = self.settings('check', self.draft)
        self.assertEqual(checked['models'][0]['name'], OFFER['name'])
        self.assertEqual(self.server.requests, [('GET', '/api/engines')])
        saved = self.settings('save', self.draft | {'id': 'ps-' + 'a' * 32})
        row, = self.http.get(BASE).json()['connections']
        self.assertEqual(row, saved)
        return row

    def task(self, row):
        ref = row['models'][0]['ref']
        return self.verb('create', spec=spec(scope={'type': 'item', 'path': self.path},
                                           model=ref, output={'kind': 'read_text'}))

    def start(self, task):
        return self.verb('sample', taskId=task['id'])['runId']

    def result(self, run):
        return self.verb('sampleResults', runId=run)['items'][0]


class PolyscriptorJourney(PolyscriptorFixture):
    def test_saved_loopback_server_requires_external_page_policy(self):
        # An existing saved connection may have been marked local. The address
        # alone cannot exempt its models from the vault policy or send question.
        id = 'ps-' + 'a' * 32
        model = ps._inventory({'protocol': ps.PROTOCOL, 'revision': ps.UPSTREAM_REVISION, 'models': [OFFER]})[0]
        connection = self.draft | {'id': id, 'has_key': False, 'models': [model]}
        ps.private_json(ps._catalogue(), {'connections': {id: connection}, 'history': []})
        ref = ps._model_ref(connection, model)

        info = ps.source.info(ref)
        self.assertEqual(info.runs, LEAVES)
        self.assertEqual(info.read_text_destination.origin, self.origin)
        self.assertNotIn(ref, ps.source.listing(None))
        self.assertEqual(self.server.requests, [])

    def test_check_choose_review_and_accept_supplied_layout(self):
        row = self.add()
        task = self.task(row)
        ref = ModelRef(**task['model'])
        self.assertIsNone(ps.source.ready(ref))
        self.assertEqual(ps.source.info(ref).recognition_version, MODEL['version'])
        run = self.start(task)
        self.assertEqual(self.work(run)['done'], 1)
        proposal = self.result(run)['result']
        self.assertEqual(proposal['text'], 'Amber lighthouse\nPaper boat')
        self.assertEqual(proposal['layout']['reading_order'], ['line-0', 'line-1'])
        self.assertEqual(proposal['layout']['lines'][0]['polygon_px'], [[2, 2], [110, 2], [110, 20], [2, 20]])
        self.assertEqual(proposal['recognition']['connection_label'], 'Reading desk')
        self.assertEqual(self.server.submissions, [{'image_id': IMAGE, 'model_id': MODEL['id'],
                                                    'model_version': MODEL['version']}])
        content_type, payload = self.server.uploads[0]
        self.assertIn('multipart/form-data', content_type)
        self.assertIn(b'filename="page.jpg"', payload)
        self.assertNotIn(self.photo.name.encode(), payload)
        self.assertNotIn(self.path.encode(), payload)
        self.assertIsNone(self.store().load(self.path))
        self.verb('acceptSample', runId=run)
        active = self.store().load(self.path).machine_entry('read_text')['active']
        self.assertEqual(active['recognition']['model_version'], MODEL['version'])
        self.assertEqual(active['recognition']['layout'], proposal['layout'])
        self.assertEqual(self.photo.read_bytes(), self.original)

    @skipUnless(sys.platform == 'darwin', 'The prepared PDF reader uses macOS PDFKit')
    def test_full_run_skips_a_pdf_page_accepted_with_the_same_checkpoint(self):
        from rag_worker.recognition import reading_field

        pdf = self.one / 'scan.pdf'
        Image.new('RGB', (160, 100), 'white').save(pdf)
        path = f'{ONE}/{pdf.name}'
        connection = self.add()
        task = self.verb('create', spec=spec(name='Read scan', scope={'type': 'item', 'path': path},
                                           model=connection['models'][0]['ref'], output={'kind': 'read_text'}))

        first = self.verb('run', taskId=task['id'])
        self.assertEqual(self.work(first['runId'])['done'], 1)
        item, = self.verb('reviewItems', taskId=task['id'])['items']
        proposal, = item['proposals']
        self.verb('decideProposal', taskId=task['id'], path=path, proposalId=proposal['id'],
                  action='accept', revision=item['revision'])
        active = self.store().load(path).machine_entry(reading_field(1))['active']
        self.assertEqual(active['recognition']['model_version'], MODEL['version'])
        requests = self.server.requests.copy()

        second = self.verb('run', taskId=task['id'])
        completed = self.work(second['runId'])
        self.assertEqual((completed['done'], completed['skipped']), (0, 1))
        self.assertEqual(self.server.requests, requests)
        self.assertEqual(len(self.server.uploads), 1)

    def test_refuses_nonlocal_and_unbound_servers_before_media(self):
        for changes in ({'origin': 'http://localhost:8766'}, {'origin': 'http://192.0.2.1:8766'}, {'local': None}):
            self.settings('check', self.draft | changes, 422 if changes.get('local', True) is None else 409)
        with patch.object(ps, 'listener', return_value=None):
            self.settings('check', self.draft, 409)
        self.assertEqual(self.server.requests, [])
        self.server.mode = 'redirect'
        self.settings('check', self.draft, 409)
        self.assertEqual(self.server.requests, [('GET', '/api/engines')])
        self.server.mode = 'upstream'
        response = self.settings('check', self.draft, 409)
        self.assertIn('compatible', response['detail'])
        self.server.mode = 'success'
        self.server.models = [OFFER | {'execution': 'proxy'}, OFFER | {'id': 'line', 'accepts': ['line_image']}]
        self.assertEqual(self.settings('check', self.draft)['models'], [])
        self.assertEqual(self.server.uploads, [])

    def test_accepts_a_server_with_an_established_loopback_peer(self):
        with socket.create_connection(('127.0.0.1', self.server.server_port), timeout=2):
            task = self.task(self.add())
            self.assertEqual(self.work(self.start(task))['done'], 1)
        self.assertEqual(len(self.server.uploads), 1)

    def test_peer_inspection_refuses_at_check_and_before_upload(self):
        task = self.task(self.add())
        before = self.server.requests.copy()
        real_run = subprocess.run

        for cause in ('non-loopback', 'timeout', 'failed'):
            def inspect(command, **kwargs):
                if command[0] != '/usr/sbin/lsof' or '-iTCP' not in command:
                    return real_run(command, **kwargs)
                if cause == 'timeout':
                    raise subprocess.TimeoutExpired(command, kwargs['timeout'])
                if cause == 'failed':
                    raise subprocess.CalledProcessError(1, command)
                fields = (f'p{os.getpid()}\nf6\nn127.0.0.1:{self.server.server_port}\nTST=LISTEN\n'
                          'f9\nn127.0.0.1:44200->192.0.2.10:8766\nTST=ESTABLISHED\n')
                return subprocess.CompletedProcess(command, 0, fields, '')

            with self.subTest(cause=cause), patch('rag_worker.local_vision.subprocess.run', side_effect=inspect):
                checked = self.settings('check', self.draft, 409)
                self.assertIn('runs on this Mac', checked['detail'])
                self.assertEqual(self.server.requests, before)
                run = self.start(task)
                self.assertEqual(self.work(run)['failed'], 1)
                self.assertIn('runs on this Mac', self.result(run)['reason'])
                self.assertEqual(self.server.requests, before + [('GET', '/api/engines')])
                self.assertEqual(self.server.uploads, [])
                before = self.server.requests.copy()

    def test_wildcard_listener_explains_how_to_bind_to_loopback(self):
        fields = f'p{os.getpid()}\ncPython\nf6\nn*:{self.server.server_port}\n'
        with patch('rag_worker.local_vision.subprocess.run', return_value=subprocess.CompletedProcess([], 0, fields, '')):
            response = self.settings('check', self.draft, 409)
        self.assertIn('Start Polyscriptor with --host 127.0.0.1', response['detail'])
        self.assertEqual(self.server.requests, [])

    def test_damaged_catalogue_has_no_connections_or_models(self):
        self.add()
        catalogue = ps._catalogue()
        for damaged in ('{', '{"connections":{"ps-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa":{"models":[null]}},"history":[]}'):
            with self.subTest(damaged=damaged):
                catalogue.write_text(damaged)
                listed = self.http.get(BASE).json()
                self.assertEqual(listed['connections'], [])
                self.assertIn('could not be read', listed['issue'])
                self.assertEqual(ps.source.listing(None), [])
                self.settings('save', self.draft | {'id': 'ps-' + 'b' * 32}, 409)
                self.assertEqual(catalogue.read_text(), damaged)

    def test_stop_timeout_provider_failure_lost_socket_and_wrong_model_leave_no_reading(self):
        task = self.task(self.add())
        accepted = self.start(task)
        self.work(accepted)
        self.verb('acceptSample', runId=accepted)
        for mode, words in [('error', 'failed'), ('gone', 'stopped responding'), ('mismatch', 'identity'),
                            ('wrong-image', 'identity'), ('queued', 'timed out')]:
            with self.subTest(mode=mode), patch.object(ps, 'JOB_SECONDS', 1.5 if mode == 'queued' else 120):
                self.server.mode = mode
                run = self.start(task)
                self.assertEqual(self.work(run)['failed'], 1)
                reason = self.result(run)['reason']
                self.assertIn(words, reason)
                self.assertNotIn('private provider error', reason)
                with self.assertRaises(TaskError):
                    self.verb('acceptSample', runId=run)
        self.server.polled.clear()
        self.server.mode = 'queued'
        run = self.start(task)
        self.work(run, cancelled=self.server.polled.is_set)
        self.verb('stop', runId=run)
        self.assertEqual(self.verb('sampleResults', runId=run)['state'], 'stopped')
        self.assertEqual(self.server.requests[-1], ('DELETE', JOB_PATH))
        with self.assertRaises(TaskError):
            self.verb('acceptSample', runId=run)
        active = self.store().load(self.path).machine_entry('read_text')['active']
        self.assertEqual(active['recognition_run'], accepted)

    def test_refresh_requires_reselection_after_the_checkpoint_changes(self):
        row = self.add()
        task = self.task(row)
        self.server.models = [OFFER | {'version': 'checkpoint-2'}]
        stale = self.start(task)
        self.assertEqual(self.work(stale)['failed'], 1)
        self.assertIn('no longer ready', self.result(stale)['reason'])
        self.assertEqual(self.server.uploads, [])
        updated = self.settings('refresh', {'id': row['id']})
        self.assertNotEqual(updated['models'][0]['ref'], task['model'])
        self.assertEqual([entry['action'] for entry in ps.history()], ['engine-server-added', 'engine-server-checked'])
        selected = self.task(updated | {'id': row['id']})
        run = self.start(selected)
        self.assertEqual(self.work(run)['failed'], 1)  # fixture replies with the former model revision
        self.assertIn('identity', self.result(run)['reason'])
        self.assertEqual(self.server.submissions[0]['model_version'], 'checkpoint-2')
