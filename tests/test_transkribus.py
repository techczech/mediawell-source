"""Synthetic Transkribus HTTP through the task runner and one-page upload permit."""
from base64 import b64decode
from io import BytesIO
import json
import os
from threading import Event, Thread
from unittest.mock import patch

import httpx
from PIL import Image

from rag_worker import task_models, task_runner, transkribus
from rag_worker.read_text_consent import AMBIGUOUS, REMOTE_UNCONFIRMED
from rag_worker.task_store import TaskError
from tests.test_model_sources import FakeMain
from tests.test_task_runner import Base, ONE, VAULT, spec

CONNECTION = 'tr-' + '1' * 32
MODEL = {'source': 'transkribus', 'id': CONNECTION + '/579509'}
CATALOGUE = {'id': CONNECTION, 'models': [{'id': '579509', 'name': 'Text Titan II'}]}
JOB = '/v2/processes/42'
RESULT = b'''<PcGts xmlns="http://schema.primaresearch.org/PAGE/gts/pagecontent/2013-07-15">
<Page imageFilename="provider-page.jpg" imageWidth="160" imageHeight="100">
<TextRegion id="r1"><Coords points="0,0 160,0 160,100 0,100"/>
<TextLine id="l1"><Coords points="2,2 120,2 120,20 2,20"/>
<TextEquiv conf="0.9"><Unicode>Paper lighthouse</Unicode></TextEquiv>
</TextLine></TextRegion></Page></PcGts>'''


class TranskribusJourney(Base):
    def setUp(self):
        super().setUp()
        self.main = FakeMain()
        self.addCleanup(self.main.close)
        self.main.local_only[VAULT] = False
        self.main.policy_revision = 'fixture-transkribus-1'
        self.enterContext(patch.dict(os.environ, SESSION_SEARCH_SETTINGS_ORIGIN=self.main.url,
                                     SESSION_SEARCH_SETTINGS_TOKEN='synthetic-settings'))
        self.photo = self.one / 'private-original.jpg'
        Image.new('RGB', (160, 100), 'white').save(self.photo)
        self.path = f'{ONE}/{self.photo.name}'
        self.requests = []
        self.uploads = []
        self.mode = 'success'
        self.on_poll = lambda: None
        self.token = 'mock-access-one'
        real_client = httpx.Client
        self.enterContext(patch('httpx.Client', side_effect=lambda *args, **kwargs: real_client(
            *args, **kwargs, transport=httpx.MockTransport(self.respond))))
        self.enterContext(patch.object(transkribus, 'POLL_INTERVAL', 0.1))

    def respond(self, request):
        if str(request.url) == self.main.url + '/transkribus':
            query = json.loads(request.content)
            if query['action'] == 'catalogue':
                return httpx.Response(200, json={'connection': CATALOGUE})
            if query['vaultId'] != VAULT or self.main.local_only[VAULT]:
                return httpx.Response(200, json={})
            self.assertEqual(query['id'], CONNECTION)
            if 'rejected' in query:
                self.assertEqual(query['rejected'], transkribus.sha256(self.token.encode()).hexdigest())
                self.token = 'mock-access-two'
            return httpx.Response(200, json={'access': self.token})

        self.assertEqual(request.url.scheme + '://' + request.url.host, transkribus.ORIGIN)
        self.requests.append((request.method, request.url.path))
        self.assertEqual(request.headers['Authorization'], 'Bearer ' + self.token)
        if request.method == 'POST':
            self.assertEqual(request.url.path, '/v2/processes')
            data = json.loads(request.content)
            self.assertEqual(set(data), {'image', 'config'})
            self.assertEqual(data['config'], {'textRecognition': {'htrId': 579509}})
            self.assertEqual(set(data['image']), {'base64'})
            with Image.open(BytesIO(b64decode(data['image']['base64'], validate=True))) as image:
                self.assertEqual(image.size, (160, 100))
            self.assertNotIn(self.path, request.content.decode())
            self.uploads.append(data)
            if self.mode == 'unconfirmed':
                raise httpx.ReadError('private provider response')
            return httpx.Response(200, json={'processId': 42, 'status': 'CREATED',
                'links': [{'rel': 'result', 'href': 'https://untrusted.invalid/bearer'}]})
        if request.url.path == JOB:
            self.on_poll()
            if self.mode == 'lost':
                raise httpx.ReadError('no answer')
            if self.mode == 'expired-token' and self.token == 'mock-access-one':
                return httpx.Response(401)
            if self.mode == 'redirect':
                return httpx.Response(307, headers={'Location': 'https://untrusted.invalid/cross-origin'})
            state = {'pending': 'RUNNING', 'failed': 'FAILED', 'cancelled': 'CANCELLED'}.get(self.mode, 'FINISHED')
            return httpx.Response(200, json={'processId': 42, 'status': state, 'message': 'private provider detail'})
        self.assertEqual(request.method, 'GET')
        self.assertEqual(request.url.path, JOB + '/page')
        if self.mode == 'expired':
            return httpx.Response(404)
        return httpx.Response(200, content=RESULT, headers={'Content-Type': 'application/xml'})

    def prepare(self, run_id=None, *, batch=False):
        new = run_id is None
        if new:
            task = self.verb('create', spec=spec(scope={'type': 'item', 'path': self.path},
                                               model=MODEL, output={'kind': 'read_text'}))
            self.task_id = task['id']
        asked = (self.verb('askSample', taskId=self.task_id) if new and not batch
                 else self.verb('askRun', taskId=self.task_id, runId=run_id))
        run = asked['runId']
        task_runner.run_job(self.manager.started[-1], lambda: False, lambda **_: None)
        question = self.verb('askStatus', runId=run)
        if new:
            self.assertEqual(question['items'], 1)
            self.assertEqual(question['sends'][0]['destination'], transkribus.ORIGIN)
            self.assertEqual(question['sends'][0]['model'], '579509')
            self.assertFalse(question['sends'][0]['instruction'])
            self.verb('grantSend', runId=run, nonce=question['nonce'])
        else:
            self.assertFalse(question['asks'])
        return run

    def result(self, run):
        return self.verb('sampleResults', runId=run)['items'][0]

    def test_refreshes_safe_get_and_returns_reviewable_page_xml_after_one_post(self):
        refs = task_models.offers(VAULT, 'image')['models']
        self.assertIn(MODEL, [{key: row[key] for key in MODEL} for row in refs])
        self.main.local_only[VAULT] = True
        self.assertNotIn('transkribus', {row['source'] for row in task_models.offers(VAULT, 'image')['models']})
        self.main.local_only[VAULT] = False
        self.mode = 'expired-token'
        run = self.prepare()
        self.assertEqual(self.requests, [])
        self.assertEqual(self.work(run)['done'], 1)
        self.assertEqual(self.requests, [('POST', '/v2/processes'), ('GET', JOB), ('GET', JOB), ('GET', JOB + '/page')])
        result = self.result(run)['result']
        self.assertEqual(result['text'], 'Paper lighthouse')
        self.assertEqual(result['layout']['lines'][0]['confidence']['value'], 0.9)
        self.assertNotIn('pageXmlEvidence', result)
        self.assertEqual(self.records(), [])
        with self.assertRaisesRegex(TaskError, 'accept the reading in Review'):
            self.verb('acceptSample', runId=run)
        asked = self.verb('askRun', taskId=self.task_id)
        batch = asked['runId']
        task_runner.run_job(self.manager.started[-1], lambda: False, lambda **_: None)
        question = self.verb('askStatus', runId=batch)
        self.verb('grantSend', runId=batch, nonce=question['nonce'])
        self.assertEqual(self.work(batch)['done'], 1)
        item, = self.verb('reviewItems', taskId=self.task_id)['items']
        self.assertIsNone(self.store().load(self.path).machine_entry('read_text'))
        self.verb('decideProposal', taskId=self.task_id, path=self.path, proposalId=item['proposals'][0]['id'],
                  action='accept', revision=item['revision'])
        record = self.store().load(self.path).machine_entry('read_text')['active']
        evidence, = list(self.record.rglob(record['reading_xml_ref'] + '.json'))
        self.assertEqual(b64decode(json.loads(evidence.read_text())['bytes_base64']), RESULT)

    def test_lost_id_is_ambiguous_and_known_id_resumes_without_resubmission(self):
        self.mode = 'unconfirmed'
        run = self.prepare()
        self.assertEqual(self.work(run)['failed'], 1)
        self.assertEqual(self.result(run)['reason'], AMBIGUOUS)
        self.work(run)
        self.assertEqual(len(self.uploads), 1)
        self.mode = 'lost'
        run = self.prepare(batch=True)
        self.assertEqual(self.work(run)['state'], 'waiting')
        self.mode = 'success'
        self.prepare(run)
        self.assertEqual(self.work(run)['done'], 1)
        self.assertEqual(len(self.uploads), 2)

    def test_stop_pending_job_closes_upload_and_poll_grant(self):
        self.mode = 'pending'
        run = self.prepare()
        polled, stopped, release = Event(), Event(), Event()
        self.manager.is_busy = True

        def hold():
            polled.set()
            release.wait(5)

        self.on_poll = hold
        payload = self.manager.started[-1]
        worker = Thread(target=task_runner.run_job, args=(payload, stopped.is_set, lambda **_: None),
                        kwargs={'revoked': stopped.is_set}, daemon=True)
        worker.start()

        def stop():
            stopped.set()
            release.set()
            worker.join(7)
            self.assertFalse(worker.is_alive())
            self.manager.is_busy = False

        try:
            self.assertTrue(polled.wait(7))
            with patch.object(self.manager, 'stop', side_effect=stop):
                status = self.verb('stop', runId=run)
            self.assertEqual(status['state'], 'stopped')
            self.assertIn(REMOTE_UNCONFIRMED, status['reason'])
            self.assertEqual(self.requests, [('POST', '/v2/processes'), ('GET', JOB)])
            self.assertEqual(self.records(), [])
        finally:
            stopped.set()
            release.set()
            worker.join(7)

    def test_size_terminal_and_expired_results_through_page_run(self):
        run = self.prepare()
        with patch.object(transkribus, 'MAX_IMAGE', 1):
            self.assertEqual(self.work(run)['failed'], 1)
        self.assertIn('up to 20 MB', self.result(run)['reason'])
        self.assertEqual(self.requests, [])
        for self.mode, reason in [('failed', 'failed to read'), ('cancelled', 'cancelled'),
                                  ('expired', 'may have expired')]:
            with self.subTest(mode=self.mode):
                run = self.prepare()
                self.assertEqual(self.work(run)['failed'], 1)
                self.assertIn(reason, self.result(run)['reason'])
        self.assertEqual(self.records(), [])
        self.assertEqual(self.requests.count(('GET', JOB + '/page')), 1)

    def test_provider_redirect_does_not_move_a_credential_or_job(self):
        self.mode = 'redirect'
        run = self.prepare()
        self.assertEqual(self.work(run)['state'], 'waiting')
        self.assertEqual(self.requests, [('POST', '/v2/processes'), ('GET', JOB)])
