"""Settings and Read text task journeys against a synthetic HTTP server."""
from contextlib import contextmanager
from email import policy
from email.parser import BytesParser
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
import json
import os
from pathlib import Path
import subprocess
import sys
from threading import Event, Thread
from unittest import skipUnless
from unittest.mock import patch
from uuid import UUID

from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from rag_worker import desktop_jobs, task_runner
from rag_worker import polyscriptor as ps
from rag_worker.task_models import LEAVES, ModelRef
from rag_worker.task_store import TaskError
from tests.test_model_sources import FakeMain
from tests.test_task_runner import Base, ONE, VAULT, spec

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
        self.draft = {'label': 'Reading desk', 'origin': self.origin}
        self.main = FakeMain()
        self.main.local_only[VAULT] = False
        self.main.policy_revision = 'fixture-policy-1'
        self.addCleanup(self.main.close)
        self.enterContext(patch.dict(os.environ, SESSION_SEARCH_SETTINGS_ORIGIN=self.main.url,
                                     SESSION_SEARCH_SETTINGS_TOKEN='synthetic-settings-fixture'))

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

    def prepare(self, ask='askSample', count=1, **args):
        prepared = self.verb(ask, **args)
        self.assertTrue(prepared['preparing'])
        run = prepared['runId']
        uploads = len(self.server.uploads)
        task_runner.run_job(self.manager.started[-1], lambda: False, lambda **_: None)
        question = self.verb('askStatus', runId=run)
        if count:
            self.assertTrue(question['asks'])
            self.assertEqual(question['items'], count)
            self.assertEqual(question['runId'], run)
        else:
            self.assertFalse(question['asks'])
        self.assertEqual(len(self.server.uploads), uploads)
        return run, question

    def confirm(self, question):
        return self.verb('grantSend', runId=question['runId'], nonce=question['nonce'])

    def read_in_review(self, task):
        """Run the task on its page, then accept the reading in Review."""
        run = self.start_confirmed(task, ask='askRun')
        self.assertEqual(self.work(run)['done'], 1)
        self.accept_in_review(task['id'], self.path)
        return run

    def start_confirmed(self, task, ask='askSample'):
        run, question = self.prepare(ask=ask, taskId=task['id'])
        self.confirm(question)
        return run


class PolyscriptorJourney(PolyscriptorFixture):
    def test_saved_loopback_server_requires_external_page_policy(self):
        # An existing saved connection may have been marked local. The address
        # alone cannot exempt its models from the vault policy or send question.
        id = 'ps-' + 'a' * 32
        model = ps._inventory({'protocol': ps.PROTOCOL, 'revision': ps.UPSTREAM_REVISION, 'models': [OFFER]})[0]
        connection = self.draft | {'id': id, 'local': True, 'has_key': False, 'models': [model]}
        ps.private_json(ps._catalogue(), {'connections': {id: connection}, 'history': []})
        ref = ps._model_ref(connection, model)

        info = ps.source.info(ref)
        self.assertEqual(info.runs, LEAVES)
        self.assertEqual(info.read_text_destination.origin, self.origin)
        self.assertNotIn(ref, ps.source.listing(None))
        self.assertEqual(self.server.requests, [])
        saved, = self.http.get(BASE).json()['connections']
        self.assertNotIn('local', saved)
        self.assertEqual(saved['models'][0]['ref'], {'id': ref.id, 'source': ref.source})
        self.assertEqual(self.settings('refresh', {'id': id}), saved)
        self.assertTrue(ps.connections()[id]['local'], 'refresh preserves existing task references')

        task = self.task(saved)
        self.main.local_only[VAULT] = True
        self.assertNotIn(ref, ps.source.listing(VAULT))
        self.assertEqual(self.verb('askSample', taskId=task['id']), {'asks': False})
        self.assertEqual(self.verb('status', runId=self.start(task))['state'], 'refused')
        self.assertEqual(self.server.uploads, [])

        self.main.local_only[VAULT] = False
        self.assertIn(ref, ps.source.listing(VAULT))
        self.assertEqual(self.verb('status', runId=self.start(task))['state'], 'paused')
        run, question = self.prepare(taskId=task['id'])
        self.assertEqual(question['sends'][0]['destinationClasses'], ['loopback'])
        self.verb('cancelSend', runId=run)
        self.assertEqual(self.server.uploads, [])

        run = self.start_confirmed(task)
        self.assertEqual(self.work(run)['done'], 1)
        self.assertEqual(len(self.server.uploads), 1)

    def test_check_choose_review_and_accept_supplied_layout(self):
        row = self.add()
        task = self.task(row)
        ref = ModelRef(**task['model'])
        self.assertIsNone(ps.source.ready(ref))
        self.assertEqual(ps.source.info(ref).recognition_version, MODEL['version'])
        run = self.start_confirmed(task)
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
        self.read_in_review(task)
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

        first = self.start_confirmed(task, ask='askRun')
        self.assertEqual(self.work(first)['done'], 1)
        item, = self.verb('reviewItems', taskId=task['id'])['items']
        proposal, = item['proposals']
        self.verb('decideProposal', taskId=task['id'], path=path, proposalId=proposal['id'],
                  action='accept', revision=item['revision'])
        active = self.store().load(path).machine_entry(reading_field(1))['active']
        self.assertEqual(active['recognition']['model_version'], MODEL['version'])
        requests = self.server.requests.copy()

        second, _ = self.prepare(ask='askRun', count=0, taskId=task['id'])
        completed = self.work(second)
        self.assertEqual((completed['done'], completed['skipped']), (0, 1))
        self.assertEqual(self.server.requests, requests)
        self.assertEqual(len(self.server.uploads), 1)

    def test_refuses_local_mode_and_invalid_origins_before_contacting_server(self):
        self.settings('check', self.draft | {'local': None}, 422)
        self.settings('check', self.draft | {'origin': self.origin + '/path'}, 409)
        self.settings('check', self.draft | {'local': True}, 422)
        self.settings('save', self.draft | {'local': True, 'id': 'ps-' + 'a' * 32}, 422)
        self.assertEqual(self.server.requests, [])
        self.assertEqual(self.http.get(BASE).json()['connections'], [])

    def test_settings_validation_wording_matches_desktop(self):
        drafts = [
            self.draft | {'origin': self.origin + '/page'},
            self.draft | {'origin': 'http://192.0.2.1:8766', 'key': 'synthetic-key'},
            self.draft | {'label': ' '},
        ]
        expected = [
            "Enter the server's address as http:// or https://, then the host and the port, with nothing after the port. For example: http://127.0.0.1:8766",
            'An API key is only sent over https://, unless the address is on this Mac. Change the address to https:// or remove the key.',
            'Give this connection a name of up to 80 characters.',
        ]
        self.assertEqual([self.settings('check', draft, 409)['detail'] for draft in drafts], expected)
        result = subprocess.run(['node', '-e', """
const { installPolyscriptorIpc } = require('./desktop/archive-polyscriptor.cjs');
let invoke;
installPolyscriptorIpc({
  ipcMain: { handle: (_channel, handler) => { invoke = handler; } },
  validate: () => {},
  runtime: { request: () => { throw new Error('Unexpected request'); } },
  BrowseRefused: Error,
});
Promise.all(JSON.parse(process.argv[1]).map(draft => invoke(null, 'check', draft)
  .then(() => null, error => error.message))).then(messages => console.log(JSON.stringify(messages)));
""", json.dumps(drafts)], cwd=Path(__file__).resolve().parents[1], check=True, capture_output=True, text=True)
        self.assertEqual(json.loads(result.stdout), expected)
        self.assertEqual(self.server.requests, [])

    def test_checks_only_compatible_servers(self):
        self.server.mode = 'redirect'
        self.settings('check', self.draft, 409)
        self.assertEqual(self.server.requests, [('GET', '/api/engines')])
        self.server.mode = 'upstream'
        response = self.settings('check', self.draft, 409)
        self.assertEqual(response['detail'],
                         'This server is not a version of Polyscriptor that MultiWell can use. Update Polyscriptor, then check again.')
        self.server.mode = 'success'
        self.server.models = [OFFER | {'execution': 'proxy'}, OFFER | {'id': 'line', 'accepts': ['line_image']}]
        self.assertEqual(self.settings('check', self.draft)['models'], [])
        response = self.settings('save', self.draft | {'id': 'ps-' + 'a' * 32}, 409)
        self.assertEqual(response['detail'],
                         'Connected, but no model is ready. Prepare a model that reads full pages on the server, then check again.')
        self.assertEqual(self.server.uploads, [])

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
        accepted = self.read_in_review(task)
        for mode, state, words in [('error', 'finished', 'failed'), ('gone', 'waiting', 'stopped responding'),
                                   ('mismatch', 'finished', 'answered for a different page or model'),
                                   ('wrong-image', 'finished', 'answered for a different page or model'),
                                   ('queued', 'finished', 'timed out')]:
            with self.subTest(mode=mode), patch.object(ps, 'JOB_SECONDS', 1.5 if mode == 'queued' else 120):
                self.server.mode = mode
                run = self.start_confirmed(task)
                status = self.work(run)
                self.assertEqual(status['state'], state)
                self.assertEqual(status['failed'], int(state == 'finished'))
                reason = self.result(run)['reason'] if state == 'finished' else status['reason']
                self.assertIn(words, reason)
                self.assertNotIn('private provider error', reason)
                with self.assertRaises(TaskError):
                    self.verb('acceptSample', runId=run)
        self.server.polled.clear()
        self.server.mode = 'queued'
        run = self.start_confirmed(task)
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
        stale = self.start_confirmed(task)
        self.assertEqual(self.work(stale)['failed'], 1)
        self.assertIn('no longer ready', self.result(stale)['reason'])
        self.assertEqual(self.server.uploads, [])
        updated = self.settings('refresh', {'id': row['id']})
        self.assertNotEqual(updated['models'][0]['ref'], task['model'])
        self.assertEqual([entry['action'] for entry in ps.history()], ['engine-server-added', 'engine-server-checked'])
        selected = self.task(updated | {'id': row['id']})
        run = self.start_confirmed(selected)
        self.assertEqual(self.work(run)['failed'], 1)  # fixture replies with the former model revision
        self.assertEqual(self.result(run)['reason'],
                         'Polyscriptor answered for a different page or model than the one sent, so the reading was not kept. '
                         'Check the connection in Settings and try again.')
        self.assertEqual(self.server.submissions[0]['model_version'], 'checkpoint-2')
