"""Remote Read text via the Settings, task control, and worker entry points."""
import base64
from contextlib import redirect_stderr
from dataclasses import replace
from email import policy
from email.parser import BytesParser
from io import BytesIO, StringIO
import json
import logging
import socket
import sys
from threading import Event, Thread
from unittest import skipUnless
from unittest.mock import patch

import httpx
from PIL import Image

from rag_worker import read_text_consent, recognition, task_ledger, task_models, task_run_control, task_runner, task_sources
from rag_worker.read_text_consent import AMBIGUOUS, REMOTE_UNCONFIRMED
from rag_worker.desktop_config import DesktopError
from rag_worker.task_store import TaskError
from rag_worker.vault_index import indexes
from tests import test_polyscriptor as fixture
from tests.test_model_sources import Recorder
from tests.test_task_runner import FAKE, VAULT, spec

VISION = {'source': 'openai', 'id': 'gpt-4o-mini'}
MARKER = 'synthetic-broker-fixture'


class RemoteReadText(fixture.PolyscriptorFixture):
    def test_polyscriptor_exchange_and_ledger_order(self):
        inventory = ('GET', '/api/engines')
        upload = ('POST', '/api/image/upload')
        submit = ('POST', '/api/v1/jobs')
        poll = ('GET', fixture.JOB_PATH)
        cancel = ('DELETE', fixture.JOB_PATH)
        submitted = [inventory, ('slot', 'upload'), upload, ('slot', 'submit'), submit]
        bound = [*submitted, ('slot', 'bind'), poll]
        trace = []
        mode = 'success'
        advance = task_ledger.advance_page_send

        class Reply(httpx.AsyncByteStream):
            def __init__(self, value):
                self.body = json.dumps(value).encode()

            async def __aiter__(self):
                yield self.body

        async def respond(_transport, request):
            nonlocal raster_revision
            self.assertEqual(str(request.url.copy_with(path='')), self.origin)
            operation = (request.method, request.url.path)
            trace.append(operation)
            headers, status = {}, 200
            if operation == inventory:
                headers['Set-Cookie'] = 'polyscriptor_session=fixture; Path=/'
                value = {'protocol': fixture.ps.PROTOCOL, 'revision': fixture.ps.UPSTREAM_REVISION,
                         'models': [fixture.OFFER]}
            elif operation == upload:
                self.assertEqual(request.headers['Cookie'], 'polyscriptor_session=fixture')
                raw = await request.aread()
                media = BytesParser(policy=policy.default).parsebytes(
                    f"Content-Type: {request.headers['Content-Type']}\r\n\r\n".encode() + raw)
                raster_revision = fixture.sha256(next(media.iter_parts()).get_payload(decode=True)).hexdigest()
                value = {'image_id': fixture.IMAGE, 'width': 160, 'height': 100}
            elif operation == submit:
                self.assertEqual(json.loads(await request.aread()), {
                    'image_id': fixture.IMAGE, 'model_id': fixture.OFFER['id'], 'model_version': fixture.OFFER['version']})
                status = 422 if mode == 'rejection' else 202
                value = {'status': 'queued'}
                if mode != 'ambiguity':
                    value['job_id'] = fixture.JOB
            elif operation == poll:
                if mode == 'lost':
                    raise httpx.ReadError('synthetic lost reply')
                if mode == 'revocation':
                    self.main.local_only[VAULT] = True
                if mode == 'stop':
                    self.assertTrue(task_ledger.set_send_state(run, 'live', 'stopping'))
                    trace.append(('send', 'stopping'))
                value = {'job_id': fixture.JOB, 'image_id': fixture.IMAGE, 'image_sha256': raster_revision,
                         'model_id': fixture.OFFER['id'], 'model_version': fixture.OFFER['version'],
                         'engine': fixture.OFFER['engine'], 'lines': [],
                         'status': 'running' if mode in ('revocation', 'stop') else 'done'}
            else:
                self.assertEqual(operation, cancel)
                self.assertEqual(task_ledger.send_state(run), 'cancelling')
                self.assertEqual(request.headers['Cookie'], 'polyscriptor_session=fixture')
                value = {'job_id': fixture.JOB, 'status': 'cancelled'}
            return httpx.Response(status, headers=headers, stream=Reply(value))

        def record_slot(row, ref, scope, step, **ids):
            changed = advance(row, ref, scope, step, **ids)
            if changed:
                trace.append(('slot', step))
                if step in ('submit', 'bind', 'cancel'):
                    self.assertEqual(ids['image_id'], fixture.IMAGE)
                if step in ('bind', 'cancel'):
                    self.assertEqual(ids['job_id'], fixture.JOB)
            return changed

        task = self.task(self.add())
        raster_revision = None
        with patch.object(httpx.AsyncHTTPTransport, 'handle_async_request', new=respond), \
                patch.object(task_ledger, 'advance_page_send', side_effect=record_slot), \
                patch.object(fixture.ps, 'POLL_SECONDS', 0):
            unconfirmed = self.start(task)
            self.assertEqual(self.verb('status', runId=unconfirmed)['state'], 'paused')
            self.assertEqual(trace, [])
            for mode, expected in (
                ('success', bound),
                ('rejection', [*submitted, ('slot', 'reject')]),
                ('ambiguity', submitted),
                ('revocation', bound),
                ('stop', [*bound, ('send', 'stopping'), cancel, ('slot', 'cancel')]),
                ('lost', bound),
            ):
                with self.subTest(mode=mode):
                    ask = 'askRun' if mode == 'lost' else 'askSample'
                    run, question = self.prepare(ask=ask, taskId=task['id'])
                    self.confirm(question)
                    trace.clear()
                    outcome = self.work(run, cancelled=lambda: mode == 'revocation' and self.main.local_only[VAULT])
                    self.assertEqual(trace, expected)
                    self.assertEqual(outcome['done'], int(mode == 'success'))
                    if mode == 'lost':
                        mode = 'success'
                        self.prepare(ask='askRun', count=0, taskId=task['id'], runId=run)
                        trace.clear()
                        self.assertEqual(self.work(run)['done'], 1)
                        self.assertEqual(trace, [inventory, poll])
                    if mode == 'revocation':
                        self.main.local_only[VAULT] = False

    def test_credentialless_page_requires_grant_and_follows_up_on_one_slot(self):
        task = self.task(self.add())
        unconfirmed = self.start(task)
        self.assertEqual(self.verb('status', runId=unconfirmed)['state'], 'paused')
        self.assertEqual(self.server.uploads, [])
        run, question = self.prepare(taskId=task['id'])
        self.assertEqual(question['subject']['files'], 1)
        self.assertEqual(question['subject']['pages'], 1)
        self.assertNotIn('/', question['subject']['first']['name'])
        self.assertEqual(question['sends'][0]['modelName'], fixture.OFFER['name'])
        self.assertEqual(question['sends'][0]['destination'], self.origin)
        self.confirm(question)
        status = self.work(run)
        self.assertEqual((status['done'], status['sent']), (1, 1))
        self.assertEqual(len(self.server.uploads), 1)
        self.assertEqual(len(self.server.submissions), 1)
        self.assertIn(('GET', fixture.JOB_PATH), self.server.requests)
        self.assertTrue(all(key is None for key in self.server.inventory_keys))
        self.assertEqual(self.result(run)['result']['recognition']['destination'], self.origin)

    def test_denial_exhausted_slot_and_known_job_resume(self):
        task = self.task(self.add())
        denied, question = self.prepare(taskId=task['id'])
        self.verb('cancelSend', runId=denied)
        with self.assertRaises(TaskError):
            self.confirm(question)
        self.assertEqual(self.server.uploads, [])
        run, question = self.prepare(ask='askRun', taskId=task['id'])
        self.confirm(question)
        self.server.mode = 'gone'
        self.assertEqual(self.work(run)['state'], 'waiting')
        self.assertEqual(len(self.server.uploads), 1)
        self.server.mode = 'success'
        self.assertEqual(self.prepare(ask='askRun', count=0, taskId=task['id'], runId=run)[0], run)
        self.assertEqual(self.work(run)['done'], 1)
        self.assertEqual(len(self.server.uploads), 1)
        self.assertEqual(len(self.server.submissions), 1)

    def test_a_broken_preparation_on_resume_keeps_the_known_job_reachable(self):
        task = self.task(self.add())
        run, question = self.prepare(ask='askRun', taskId=task['id'])
        self.confirm(question)
        self.server.mode = 'gone'       # the job id is known, then polling is interrupted
        self.assertEqual(self.work(run)['state'], 'waiting')
        self.assertEqual(len(self.server.uploads), 1)
        self.server.mode = 'success'

        with patch.object(read_text_consent, 'scope_for', side_effect=KeyError('synthetic preparation fault')):
            resumed = self.verb('askRun', taskId=task['id'], runId=run)
            self.assertTrue(resumed['preparing'])
            task_runner.run_job(self.manager.started[-1], lambda: False, lambda **_: None)
        seen = self.verb('askStatus', runId=run)
        self.assertNotIn('nonce', seen)
        view = self.verb('status', runId=run)
        self.assertIn(view['state'], task_ledger.RESUMABLE)
        self.assertNotIn('nothing was sent', view['reason'])
        self.assertIn('sent no further pages', view['reason'])
        self.assertIn('checking where the page would go', view['reason'])
        with indexes.using(VAULT):
            slot, = task_ledger.send_rows(run)
        self.assertEqual((slot['sent'], slot['job_id']), (1, fixture.JOB))

        # Resume again: the known job is polled, nothing is uploaded twice.
        self.assertEqual(self.prepare(ask='askRun', count=0, taskId=task['id'], runId=run)[0], run)
        self.assertEqual(self.work(run)['done'], 1)
        self.assertEqual(len(self.server.uploads), 1)
        self.assertEqual(len(self.server.submissions), 1)

    def test_fresh_grant_required_after_ambiguous_submission(self):
        task = self.task(self.add())
        run, question = self.prepare(taskId=task['id'])
        self.confirm(question)
        self.server.mode = 'missing-job'
        self.assertEqual(self.work(run)['failed'], 1)
        self.assertEqual(self.result(run)['reason'], AMBIGUOUS)
        for _ in range(2):
            with self.assertRaises(TaskError):
                self.confirm(question)
        self.work(run)
        self.assertEqual(len(self.server.uploads), 1)
        again, offer = self.prepare(taskId=task['id'])
        self.assertTrue(offer['retry'])
        self.server.mode = 'success'
        self.confirm(offer)
        self.assertEqual(self.work(again)['done'], 1)
        self.assertEqual(len(self.server.uploads), 2)

    def test_definite_job_rejection_does_not_warn_on_a_new_upload(self):
        task = self.task(self.add())
        run, question = self.prepare(taskId=task['id'])
        self.confirm(question)
        self.server.mode = 'reject-job'
        self.assertEqual(self.work(run)['failed'], 1)
        self.assertIn('refused the job', self.result(run)['reason'])
        _, again = self.prepare(taskId=task['id'])
        self.assertFalse(again['retry'])

    def test_resolution_class_change_blocks_upload_but_loopback_rotation_does_not(self):
        host = 'reader.example.test'
        self.draft['origin'] = self.origin.replace('127.0.0.1', host)
        actual_lookup = socket.getaddrinfo
        addresses = ['127.0.0.1']

        def lookup(name, port, *args, **kwargs):
            if name in (host, host.encode()):
                return [entry for address in addresses for entry in actual_lookup(address, port, *args, **kwargs)]
            return actual_lookup(name, port, *args, **kwargs)

        with patch.object(socket, 'getaddrinfo', side_effect=lookup):
            task = self.task(self.add())
            run, question = self.prepare(taskId=task['id'])
            self.confirm(question)
            addresses[:] = ['127.0.0.2', '127.0.0.1']
            self.assertEqual(self.work(run)['done'], 1)

            run, question = self.prepare(taskId=task['id'])
            self.confirm(question)
            addresses.append('192.0.2.1')
            self.assertEqual(self.work(run)['state'], 'refused')
            self.assertEqual(len(self.server.uploads), 1)
            _, fresh = self.prepare(taskId=task['id'])
            self.assertEqual(fresh['sends'][0]['destinationClasses'], ['loopback', 'public'])

    def test_external_vision_waits_at_the_first_key_or_rate_limit_refusal(self):
        self.main.keys['openai'] = MARKER
        paths = [self.path]
        for number in (2, 3):
            photo = self.one / f'page-{number}.jpg'
            Image.new('RGB', (160, 100), 'white').save(photo)
            paths.append(f'{fixture.ONE}/{photo.name}')

        for status, reason in ((401, 'did not accept your key'), (403, 'did not accept your key'),
                               (429, 'reached its limit')):
            with self.subTest(status=status):
                service = Recorder(lambda _handler: (status, {'error': 'private provider error'}))
                self.addCleanup(service.close)
                with patch.dict(task_sources.BASES, openai=service.url):
                    task = self.verb('create', spec=spec(name=f'Vision refusal {status}', model=VISION,
                                      output={'kind': 'read_text'}, scope={'type': 'selection', 'paths': paths}))
                    run, question = self.prepare(ask='askRun', count=3, taskId=task['id'])
                    self.confirm(question)
                    view = self.work(run)
                    self.assertEqual((view['state'], view['sent'], view['failed']), ('waiting', 1, 0))
                    self.assertIn(reason, view['reason'])
                    self.assertEqual([req['method'] for req in service.requests], ['POST'])

    def test_rejected_vision_retry_preserves_warning_for_earlier_unconfirmed_submission(self):
        status = 422
        release = Event()

        def reply(_handler):
            if status is None:
                release.wait(5)
                return 503, b''
            return status, {'error': 'private provider error'}

        service = Recorder(reply)
        self.addCleanup(service.close)
        self.main.keys['openai'] = MARKER
        with patch.dict(task_sources.BASES, openai=service.url):
            task = self.verb('create', spec=spec(model=VISION, output={'kind': 'read_text'},
                                  scope={'type': 'item', 'path': self.path}))

            # A clear refusal by itself does not carry a duplicate-work warning.
            rejected, question = self.prepare(taskId=task['id'])
            self.confirm(question)
            self.assertEqual(self.work(rejected)['failed'], 1)
            self.assertIn('could not use this item', self.result(rejected)['reason'])

            uncertain, question = self.prepare(taskId=task['id'])
            self.assertFalse(question['retry'])
            status = None
            self.confirm(question)
            exchange = task_sources._exchange

            def short_deadline(*args, **kwargs):
                return exchange(*args, **(kwargs | {'seconds': 1}))

            try:
                with patch.object(task_sources, '_exchange', side_effect=short_deadline):
                    self.assertEqual(self.work(uncertain)['failed'], 1)
            finally:
                release.set()
            self.assertEqual(len(service.requests), 2, 'the provider received the timed-out submission')
            self.assertEqual(self.result(uncertain)['reason'], AMBIGUOUS)

            rejected, question = self.prepare(taskId=task['id'])
            self.assertTrue(question['retry'])
            status = 422
            self.confirm(question)
            self.assertEqual(self.work(rejected)['failed'], 1)
            _, question = self.prepare(taskId=task['id'])
            self.assertTrue(question['retry'])

    def test_openrouter_does_not_infer_a_hosting_provider_from_the_model_namespace(self):
        service = Recorder()
        self.addCleanup(service.close)
        self.main.keys['openrouter'] = MARKER
        model = {'source': 'openrouter', 'id': 'openai/gpt-4o-mini'}
        with patch.dict(task_sources.BASES, openrouter=service.url):
            task = self.verb('create', spec=spec(model=model, output={'kind': 'read_text'},
                                  scope={'type': 'item', 'path': self.path}))
            _, question = self.prepare(taskId=task['id'])
            self.assertEqual(question['sends'][0]['company'], 'OpenRouter')
            self.assertEqual(question['sends'][0]['model'], model['id'])
            self.assertIn('upstreamProvider', question['sends'][0])
            self.assertIsNone(question['sends'][0]['upstreamProvider'])
            self.assertEqual(service.requests, [])

    def test_policy_revocation_stops_a_queued_run_and_an_active_job(self):
        task = self.task(self.add())
        run, question = self.prepare(ask='askRun', taskId=task['id'])
        self.manager.is_busy = True
        self.assertEqual(self.confirm(question)['state'], 'queued')
        self.main.policy_revision = 'fixture-policy-2'
        self.manager.is_busy = False
        self.assertIsNone(self.verb('tick', idleSeconds=0)['started'])
        self.assertEqual(self.verb('status', runId=run)['state'], 'refused')
        self.assertEqual(self.server.uploads, [])

        run, question = self.prepare(taskId=task['id'])
        self.confirm(question)
        self.server.mode = 'queued'

        revoked = Event()

        def revoke():
            self.main.local_only[VAULT] = True
            self.main.policy_revision = 'fixture-policy-3'
            revoked.set()

        self.server.before_poll = revoke
        task_runner.run_job(self.manager.started[-1], revoked.is_set, lambda **_: None, revoked=revoked.is_set)
        status = self.verb('status', runId=run)
        self.assertEqual(status['state'], 'paused')
        self.assertIn(REMOTE_UNCONFIRMED, status['reason'])
        self.assertEqual(self.server.requests.count(('GET', fixture.JOB_PATH)), 1)
        self.main.local_only[VAULT] = False
        self.assertIn(REMOTE_UNCONFIRMED, self.verb('stop', runId=run)['reason'])
        self.assertNotIn(('DELETE', fixture.JOB_PATH), self.server.requests)

    def test_user_stop_sends_one_delete_with_the_bound_jobs_session(self):
        task = self.task(self.add())
        self.server.mode = 'queued'
        self.server.cancel_needs_cookie = True
        for answer in ('cancelled', 'cancelling'):
            with self.subTest(answer=answer):
                self.server.cancel_status = answer
                self.server.polled.clear()
                before, uploads = len(self.server.requests), len(self.server.uploads)
                run, question = self.prepare(taskId=task['id'])
                self.confirm(question)
                self.manager.is_busy = True
                signal_stop, release_poll = Event(), Event()
                self.server.before_poll = lambda: release_poll.wait(8)
                payload = self.manager.started[-1]
                worker = Thread(target=task_runner.run_job, args=(payload, signal_stop.is_set, lambda **_: None),
                                kwargs={'revoked': signal_stop.is_set}, daemon=True)

                def stop_worker():
                    signal_stop.set()
                    release_poll.set()
                    worker.join(8)
                    self.assertFalse(worker.is_alive())
                    self.manager.is_busy = False

                worker.start()
                try:
                    self.assertTrue(self.server.polled.wait(8))
                    with patch.object(self.manager, 'stop', side_effect=stop_worker):
                        view = self.verb('stop', runId=run)
                finally:
                    signal_stop.set()
                    release_poll.set()
                    worker.join(8)
                    self.manager.is_busy = False
                self.assertEqual(view['state'], 'stopped')
                if answer == 'cancelled':
                    self.assertIn('The server cancelled the job', view['reason'])
                    self.assertIn('Deletion', view['reason'])
                else:
                    self.assertIn(REMOTE_UNCONFIRMED, view['reason'])
                self.verb('stop', runId=run)
                made = self.server.requests[before:]
                self.assertEqual([request for request in made if request[0] == 'DELETE'], [('DELETE', fixture.JOB_PATH)])
                self.assertEqual(made.count(('GET', fixture.JOB_PATH)), 1)
                self.assertEqual(len(self.server.uploads) - uploads, 1)

    def test_stop_can_cancel_a_paused_job_while_policy_still_permits_it(self):
        task = self.task(self.add())
        run, question = self.prepare(ask='askRun', taskId=task['id'])
        self.confirm(question)
        self.server.mode = 'queued'
        self.assertEqual(self.work(run, cancelled=self.server.polled.is_set)['state'], 'paused')
        self.assertNotIn(('DELETE', fixture.JOB_PATH), self.server.requests)
        self.assertIn('The server cancelled the job', self.verb('stop', runId=run)['reason'])
        self.assertEqual(self.server.requests[-1], ('DELETE', fixture.JOB_PATH))
        self.assertEqual(len(self.server.uploads), 1)

    def test_stop_refuses_to_cancel_at_a_changed_destination(self):
        saved = self.add()
        task = self.task(saved)
        run, question = self.prepare(ask='askRun', taskId=task['id'])
        self.confirm(question)
        self.server.mode = 'queued'
        self.assertEqual(self.work(run, cancelled=self.server.polled.is_set)['state'], 'paused')
        replacement, address = self.enterContext(fixture.fake_server())
        self.settings('remove', {'id': saved['id']})
        self.settings('save', self.draft | {'id': saved['id'], 'origin': address})
        self.assertIn(REMOTE_UNCONFIRMED, self.verb('stop', runId=run)['reason'])
        self.assertNotIn(('DELETE', fixture.JOB_PATH), self.server.requests)
        self.assertNotIn(('DELETE', fixture.JOB_PATH), replacement.requests)
        self.assertEqual((len(self.server.uploads), len(replacement.uploads)), (1, 0))

    def test_grant_binds_vault_and_run_and_nonce_once(self):
        task = self.task(self.add())
        run, question = self.prepare(taskId=task['id'])
        other, second = self.prepare(taskId=task['id'])
        with self.assertRaises(TaskError):
            self.verb('grantSend', runId=other, nonce=question['nonce'])
        alternative = replace(self.place(), vault_id='b' * 32)
        indexes.open(alternative.vault_id)
        self.addCleanup(indexes.close, alternative.vault_id)
        with self.assertRaises(TaskError):
            task_runner.handle(self.manager, alternative, 'grantSend', {'runId': run, 'nonce': question['nonce']})
        self.confirm(question)
        with self.assertRaises(TaskError):
            self.confirm(question)
        self.assertEqual(self.work(run)['done'], 1)
        self.assertEqual(len(self.server.uploads), 1)
        self.assertNotEqual(second['nonce'], question['nonce'])

    def test_grant_refuses_changed_page_payload_model_or_output(self):
        task = self.task(self.add())
        run, question = self.prepare(taskId=task['id'])
        self.confirm(question)
        original_raster = recognition._raster

        def changed_raster(data, suffix):
            pixels = BytesIO()
            Image.new('RGB', (160, 100), 'red').save(pixels, 'JPEG')
            return original_raster(pixels.getvalue(), suffix)

        with patch.object(recognition, '_raster', side_effect=changed_raster):
            self.assertEqual(self.work(run)['state'], 'refused')
        self.assertEqual(self.server.uploads, [])

        run, question = self.prepare(taskId=task['id'])
        self.confirm(question)
        Image.new('RGB', (160, 100), 'blue').save(self.photo)
        self.assertEqual(self.work(run)['state'], 'refused')
        self.assertEqual(self.server.uploads, [])

        _, question = self.prepare(taskId=task['id'])
        self.verb('edit', taskId=task['id'], changes={'output': {'kind': 'description'}})
        with self.assertRaises(TaskError):
            self.confirm(question)
        self.verb('edit', taskId=task['id'], changes={'output': {'kind': 'read_text'}})
        _, question = self.prepare(taskId=task['id'])
        self.verb('edit', taskId=task['id'], changes={'model': FAKE})
        with self.assertRaises(TaskError):
            self.confirm(question)
        self.assertEqual(self.server.uploads, [])

    def test_connection_revision_and_origin_changes_require_new_confirmation(self):
        saved = self.add()
        task = self.task(saved)
        run, question = self.prepare(taskId=task['id'])
        self.confirm(question)
        self.settings('remove', {'id': saved['id']})
        self.settings('save', self.draft | {'id': saved['id'], 'label': 'Other connection'})
        self.assertEqual(self.work(run)['state'], 'refused')
        self.assertEqual(self.server.uploads, [])

        run, question = self.prepare(taskId=task['id'])
        self.confirm(question)
        replacement, address = self.enterContext(fixture.fake_server())
        self.settings('remove', {'id': saved['id']})
        self.settings('save', self.draft | {'id': saved['id'], 'origin': address})
        self.assertEqual(self.work(run)['state'], 'refused')
        self.assertEqual((self.server.uploads, replacement.uploads), ([], []))

    def test_unrequested_locations_and_redirects_never_become_requests_or_diagnostics(self):
        task = self.task(self.add())
        for mode in ('unsolicited', 'redirect-poll'):
            with self.subTest(mode=mode):
                run, question = self.prepare(taskId=task['id'])
                self.confirm(question)
                self.server.mode = mode
                output = StringIO()
                log = logging.StreamHandler(output)
                logger = logging.getLogger('httpx')
                level = logger.level
                logger.setLevel(logging.INFO)
                logger.addHandler(log)
                try:
                    self.work(run)
                finally:
                    logger.removeHandler(log)
                    logger.setLevel(level)
                row = self.result(run)
                self.assertIsNone(row['result'])
                self.assertNotIn('private-fixture', str(row) + output.getvalue())
        self.assertFalse(any('/unsolicited' in route for _, route in self.server.requests))

    def test_local_only_hides_remote_loopback_and_unclassified_connections_refuse(self):
        saved = self.add()
        task = self.task(saved)
        self.assertIn(saved['models'][0]['ref']['id'], {row['id'] for row in self.verb('models')['models']})
        self.main.local_only[VAULT] = True
        offers = self.verb('models')
        model = saved['models'][0]
        self.assertNotIn(model['ref']['id'], {row['id'] for row in offers['models']})
        withheld = {'name': model['name'], 'connection': {'id': saved['id'], 'label': saved['label']},
                    'engine': model['engine'], 'reason': 'local-only', **model['ref']}
        self.assertEqual(offers['withheld'], [withheld])
        label = {'name': model['name'], 'connection': saved['label']}
        self.assertEqual(self.verb('get', taskId=task['id'])['modelLabel'], label)
        self.assertEqual(next(row for row in self.verb('list') if row['id'] == task['id'])['modelLabel'], label)
        self.assertEqual(self.verb('askSample', taskId=task['id']), {'asks': False})
        self.assertEqual(self.verb('status', runId=self.start(task))['state'], 'refused')
        self.settings('check', self.draft | {'local': None}, 422)
        catalogue = fixture.ps._catalogue()
        settings = json.loads(catalogue.read_text())
        settings['connections'][saved['id']]['origin'] = {'unknown': 'origin'}
        catalogue.write_text(json.dumps(settings))
        self.assertEqual(self.http.get(fixture.BASE).json()['connections'], [])
        self.assertEqual(self.server.uploads, [])

    def test_second_candidate_only_is_asked_and_refusal_keeps_the_local_reading(self):
        remote = self.add()['models'][0]['ref']

        def read(ref, request):
            return recognition.recognition_result(request, 'Local reading', engine='Fixture', model_id=ref.id, model_name='Local')

        info = replace(self.model.info(None), outputs=frozenset({'read_text'}))
        with patch.object(self.model, 'info', return_value=info), patch.object(self.model, 'call', side_effect=read):
            task = self.verb('create', spec=spec(scope={'type': 'item', 'path': self.path}, output={'kind': 'read_text'}))
            args = {'taskId': task['id'], 'sampleTarget': {'path': self.path, 'compare': True}}
            self.assertEqual(self.verb('askSample', **args), {'asks': False})
            run = self.verb('sample', **args)['runId']
            self.assertEqual(self.work(run)['done'], 1)
            second = {'taskId': task['id'], 'candidates': [{'model': remote, 'instruction': task['instruction']}],
                      'sampleTarget': {'compareRunId': run}}
            self.assertEqual(self.prepare(**second)[0], run)
            self.verb('cancelSend', runId=run)
            local, refused = self.verb('sampleResults', runId=run)['items']
            self.assertEqual(local['result']['text'], 'Local reading')
            self.assertIn('Cancelled', refused['reason'])
            self.assertEqual(self.server.uploads, [])
            trial = self.verb('run', taskId=task['id'], sampleRunId=run)
            self.assertEqual(self.work(trial['runId'])['done'], 1)

            run = self.verb('sample', **args)['runId']
            self.assertEqual(self.work(run)['done'], 1)
            second['sampleTarget'] = {'compareRunId': run}
            _, question = self.prepare(**second)
            self.confirm(question)
            self.assertEqual(self.work(run)['done'], 2)
            first, last = self.verb('sampleResults', runId=run)['items']
            self.assertEqual(first['result']['recognition']['raster_revision'], last['result']['recognition']['raster_revision'])
            self.assertEqual(len(self.server.uploads), 1)
            # Selecting the remote candidate and re-running asks for the upload again.
            self.verb('edit', taskId=task['id'], changes={'model': remote})
            proposal = self.verb('reviewItems', taskId=task['id'])['items'][0]
            unread = proposal['proposals'][0]
            self.verb('decideProposal', taskId=task['id'], path=self.path, proposalId=unread['id'],
                      action='reject', revision=proposal['revision'])
            _, fresh = self.prepare(ask='askRun', taskId=task['id'], sampleRunId=run)
            self.assertEqual(fresh['sends'][0]['destination'], self.origin)

    def test_replacing_a_failed_comparison_send_requires_fresh_consent(self):
        task = self.task(self.add())
        readers = []
        for key, model_id in [('b', 'reader-b'), ('c', 'reader-c')]:
            server, origin = self.enterContext(fixture.fake_server(fixture.OFFER | {'id': model_id}))
            connection = self.settings('save', self.draft | {'id': 'ps-' + key * 32, 'origin': origin})
            readers.append((server, connection['models'][0]['ref']))
        sample, question = self.prepare(taskId=task['id'], sampleTarget={'path': self.path, 'compare': True})
        self.confirm(question)
        self.assertEqual(self.work(sample)['done'], 1)

        def ask_for(model):
            return self.prepare(taskId=task['id'], sampleTarget={'compareRunId': sample},
                                candidates=[{'model': model, 'instruction': task['instruction']}])

        failing, model_b = readers[0]
        _, declined = ask_for(model_b)
        self.verb('cancelSend', runId=sample)
        self.assertEqual(failing.uploads, [])
        _, allowed = ask_for(model_b)
        with self.assertRaises(TaskError):
            self.confirm(declined)
        # A stale reply neither grants nor cancels the newer question about this page.
        failing.mode = 'error'
        self.confirm(allowed)
        self.assertEqual(self.work(sample)['failed'], 1)
        replacement, model_c = readers[1]
        _, proposed = ask_for(model_c)
        self.assertEqual(replacement.uploads, [])
        self.confirm(proposed)
        self.assertEqual(self.work(sample)['done'], 2)
        self.assertEqual([len(server.uploads) for server in (self.server, failing, replacement)], [1, 1, 1])
        self.verb('stop', runId=sample)
        with indexes.using(VAULT):
            self.assertIsNone(task_ledger.comparison_page(sample))

    def test_running_a_finished_remote_first_side_releases_the_comparison_raster(self):
        task = self.task(self.add())
        sample, question = self.prepare(taskId=task['id'], sampleTarget={'path': self.path, 'compare': True})
        self.confirm(question)
        self.assertEqual(self.work(sample)['done'], 1)
        with indexes.using(VAULT):
            self.assertIsNotNone(task_ledger.comparison_page(sample))
        self.assertEqual(self.verb('sampleResults', runId=sample)['items'][0]['pageRun'], 'sends')

        page_run, fresh = self.prepare(ask='askRun', taskId=task['id'], sampleRunId=sample)
        self.assertNotEqual(page_run, sample)
        self.assertEqual(fresh['sends'][0]['destination'], self.origin)
        self.assertIs(fresh['sends'][0]['again'], True)
        self.assertEqual(len(self.server.uploads), 1)
        with indexes.using(VAULT):
            self.assertIsNotNone(task_ledger.comparison_page(sample))
        self.confirm(fresh)
        with indexes.using(VAULT):
            self.assertIsNone(task_ledger.comparison_page(sample))
        self.assertEqual(self.work(page_run)['done'], 1)
        self.assertEqual(len(self.server.uploads), 2)

    def test_declining_page_run_keeps_the_checked_raster_for_the_other_reader(self):
        task = self.task(self.add())
        sample, question = self.prepare(taskId=task['id'], sampleTarget={'path': self.path, 'compare': True})
        self.confirm(question)
        self.assertEqual(self.work(sample)['done'], 1)
        page_run, _ = self.prepare(ask='askRun', taskId=task['id'], sampleRunId=sample)
        self.verb('cancelSend', runId=page_run)
        self.assertEqual(len(self.server.uploads), 1)
        self.assertEqual(self.verb('reviewItems', taskId=task['id'])['items'], [])
        # A run that is not the sample's own says nothing about a second send.
        whole_run, plain = self.prepare(ask='askRun', taskId=task['id'])
        self.assertNotIn(whole_run, (sample, page_run))
        self.assertNotIn('again', plain['sends'][0])
        self.verb('cancelSend', runId=whole_run)
        self.assertEqual(len(self.server.uploads), 1)

        info = replace(self.model.info(None), outputs=frozenset({'read_text'}))

        def read(ref, request):
            request.page.read_raster()
            return recognition.recognition_result(request, 'Local reading', engine='Fixture', model_id=ref.id, model_name='Local')

        with patch.object(self.model, 'info', return_value=info), patch.object(self.model, 'call', side_effect=read):
            self.verb('sample', taskId=task['id'], sampleTarget={'compareRunId': sample},
                      candidates=[{'model': FAKE, 'instruction': task['instruction']}])
            self.assertEqual(self.work(sample)['done'], 2)
        first, second = self.verb('sampleResults', runId=sample)['items']
        self.assertEqual(second['result']['text'], 'Local reading')
        self.assertEqual(first['result']['recognition']['raster_revision'], second['result']['recognition']['raster_revision'])
        self.assertEqual(len(self.server.uploads), 1)

    def test_refusing_a_remote_first_candidate_still_allows_a_local_comparison(self):
        task = self.task(self.add())
        run, question = self.prepare(taskId=task['id'], sampleTarget={'path': self.path, 'compare': True})
        self.verb('cancelSend', runId=run)
        args = {'taskId': task['id'], 'sampleTarget': {'compareRunId': run},
                'candidates': [{'model': FAKE, 'instruction': task['instruction']}]}
        info = replace(self.model.info(None), outputs=frozenset({'read_text'}))

        def read(ref, request):
            return recognition.recognition_result(request, 'Local reading', engine='Fixture', model_id=ref.id, model_name='Local')

        with patch.object(self.model, 'info', return_value=info), patch.object(self.model, 'call', side_effect=read):
            self.assertEqual(self.verb('askSample', **args), {'asks': False})
            self.verb('sample', **args)
            self.assertEqual(self.work(run)['done'], 1)
        refused, local = self.verb('sampleResults', runId=run)['items']
        self.assertIn('Cancelled', refused['reason'])
        self.assertEqual(local['result']['text'], 'Local reading')
        self.assertEqual(self.server.uploads, [])

    @skipUnless(sys.platform == 'darwin', 'The prepared PDF reader uses macOS PDFKit')
    def test_remote_pdf_batch_sends_each_selected_raster_and_no_pdf_or_surrounding_text(self):
        source = self.one / 'synthetic-scan.pdf'
        pages = [Image.new('RGB', (160, 100), colour) for colour in ('red', 'green', 'blue')]
        pages[0].save(source, save_all=True, append_images=pages[1:], title='private-surrounding-text')
        model = self.add()['models'][0]['ref']
        task = self.verb('create', spec=spec(model=model, output={'kind': 'read_text'},
                        scope={'type': 'item', 'path': f'{fixture.ONE}/{source.name}', 'pages': [1, 3]}))
        run, question = self.prepare(ask='askRun', count=2, taskId=task['id'])
        self.assertEqual(question['sends'][0]['kinds'], ['pdf'])
        self.assertEqual(question['subject'], {'files': 1, 'pages': 2, 'first': {'name': source.name, 'page': 1}})
        self.assertEqual(question['sends'][0]['modelName'], fixture.OFFER['name'])
        self.confirm(question)
        self.assertEqual(self.work(run)['done'], 2)
        self.assertEqual(len(self.server.uploads), 2)
        for channel, (content_type, body) in zip((0, 2), self.server.uploads, strict=True):
            for fragment in (b'%PDF-', source.name.encode(), b'private-surrounding-text', VAULT.encode()):
                self.assertNotIn(fragment, body)
            form = BytesParser(policy=policy.default).parsebytes(f'Content-Type: {content_type}\r\n\r\n'.encode() + body)
            part, = form.iter_parts()
            self.assertEqual(part.get_filename(), 'page.jpg')
            with Image.open(BytesIO(part.get_payload(decode=True))) as image:
                colour = image.getpixel((image.width // 2, image.height // 2))
                self.assertEqual(max(range(3), key=colour.__getitem__), channel)

    def test_external_vision_uses_page_scope_and_only_the_fixed_instruction(self):
        def answer(handler):
            if handler.command == 'GET':
                return 200, {'data': [{'id': VISION['id']}, {'id': 'gpt-3.5-turbo'}]}
            return Recorder.answer(handler)
        service = Recorder(answer)
        self.addCleanup(service.close)
        self.main.keys['openai'] = MARKER
        with patch.dict(task_sources.BASES, openai=service.url):
            tasks = self.verb('models', kind='image')['models']
            self.assertIn('read_text', next(row for row in tasks if row['id'] == VISION['id'])['outputs'])
            self.assertNotIn('read_text', next(row for row in tasks if row['id'] == 'gpt-3.5-turbo')['outputs'])
            task = self.verb('create', spec=spec(model=VISION, instruction='private user instruction',
                                    output={'kind': 'read_text'}, scope={'type': 'item', 'path': self.path}))
            direct = self.start(task)
            self.assertEqual(self.verb('status', runId=direct)['state'], 'paused')
            run, question = self.prepare(taskId=task['id'])
            self.assertTrue(question['sends'][0]['instruction'])
            self.confirm(question)
            self.assertEqual(self.work(run)['done'], 1)
            after = [row for row in service.requests if row['method'] == 'POST']
            self.assertEqual(len(after), 1)
            body = json.loads(after[0]['body'])
            self.assertEqual(set(body), {'model', 'messages', 'stream'})
            self.assertEqual(body['model'], VISION['id'])
            message, = body['messages']
            self.assertEqual(len(message['content']), 2)
            words, image = message['content']
            self.assertEqual(words['text'], recognition.VISION_INSTRUCTION)
            prefix, raster = image['image_url']['url'].split(',', 1)
            self.assertEqual(prefix, 'data:image/jpeg;base64')
            with Image.open(BytesIO(base64.b64decode(raster))) as page:
                self.assertEqual(page.size, (160, 100))
            self.assertNotIn(self.photo.name.encode(), after[0]['body'])
            self.assertNotIn(b'private user instruction', after[0]['body'])
            result = self.result(run)['result']
            self.assertEqual(result['method'], 'vision_transcription')
            self.assertEqual(result['recognition']['destination'], service.url)


    def test_provider_echo_does_not_put_key_text_page_bytes_or_signed_url_in_diagnostics(self):
        private_words = 'fixture-private-recognition'
        private_url = 'https://example.invalid/result?signature=fixture-signed-url'
        echoed = []

        def answer(handler):
            body = json.loads(service.requests[-1]['body'])
            raster = body['messages'][0]['content'][1]['image_url']['url'].split(',', 1)[1]
            echoed.extend((MARKER, raster, private_words, private_url))
            return 200, {'choices': [{'message': {'content': ' '.join(echoed)}, 'finish_reason': 'stop'}]}

        service = Recorder(answer)
        self.addCleanup(service.close)
        self.main.keys['openai'] = MARKER
        with patch.dict(task_sources.BASES, openai=service.url):
            task = self.verb('create', spec=spec(model=VISION, output={'kind': 'read_text'},
                                 scope={'type': 'item', 'path': self.path}))
            run, question = self.prepare(taskId=task['id'])
            self.confirm(question)
            stderr = StringIO()
            with redirect_stderr(stderr), self.assertLogs('httpx', level='INFO') as transport:
                self.assertEqual(self.work(run)['failed'], 1)
            self.assertEqual(len(echoed), 4)
            diagnostic = str(self.result(run)) + stderr.getvalue() + '\n'.join(transport.output)
            for private in echoed:
                self.assertFalse(private in diagnostic, 'A provider echo reached diagnostics.')
            self.assertIsNone(self.result(run)['result'])


OLD_ASK = '2026-01-01T00:00:00Z'   # a wall-clock time long past, for the record only


class PageQuestionDeadline(fixture.PolyscriptorFixture):
    """The question about one page holds for two minutes from when it is shown. After that a yes
    cannot send, a late look cannot ask again, and the person asks again from the screen."""

    def page_question(self, task, **target):
        return self.prepare(taskId=task['id'], sampleTarget=target or {'path': self.path, 'compare': True})

    def asked(self, run):
        with indexes.using(VAULT):
            return task_ledger.send_state(run)

    def test_late_yes_after_two_minutes_neither_asks_again_nor_sends(self):
        task = self.task(self.add())
        sample, question = self.page_question(task)
        with self.later(), self.assertRaisesRegex(TaskError, 'timed out'):
            self.confirm(question)
        self.assertEqual(self.asked(sample), 'expired')
        late = self.verb('askStatus', runId=sample)
        self.assertTrue(late['ended'])
        self.assertNotIn('nonce', late)
        with self.assertRaisesRegex(TaskError, 'timed out|changed'):
            self.confirm(question)
        self.assertEqual(self.server.uploads, [])
        self.assertIn('timed out', self.result(sample)['reason'])
        # Ask again: a fresh question for the same page, which a yes answers.
        again, fresh = self.prepare(
            taskId=task['id'], sampleTarget={'compareRunId': sample},
            candidates=[{'model': task['model'], 'instruction': task['instruction']}])
        self.assertEqual(again, sample)
        self.assertNotEqual(fresh['nonce'], question['nonce'])
        self.confirm(fresh)
        self.assertEqual(self.work(sample)['done'], 1)
        self.assertEqual(len(self.server.uploads), 1)

        # A page run from the chosen reading is held to the same two minutes.
        page_run, asked = self.prepare(ask='askRun', taskId=task['id'], sampleRunId=sample)
        with self.later(), self.assertRaisesRegex(TaskError, 'timed out'):
            self.confirm(asked)
        self.assertEqual(self.verb('status', runId=page_run)['state'], 'stopped')
        self.assertTrue(self.verb('askStatus', runId=page_run)['ended'])
        self.assertEqual(len(self.server.uploads), 1)

    def test_main_marks_the_question_expired_and_a_later_yes_is_refused(self):
        task = self.task(self.add())
        sample, question = self.page_question(task)
        view = self.verb('expireSend', runId=sample)
        self.assertTrue(view['expired'])
        self.assertEqual(self.asked(sample), 'expired')
        with self.assertRaises(TaskError):
            self.confirm(question)
        self.assertTrue(self.verb('askStatus', runId=sample)['ended'])
        self.assertEqual(self.server.uploads, [])

    def test_preparation_that_outlasts_the_wait_asks_nothing_later(self):
        task = self.task(self.add())
        prepared = self.verb('askSample', taskId=task['id'], sampleTarget={'path': self.path, 'compare': True})
        self.assertTrue(prepared['preparing'])
        sample = prepared['runId']
        self.manager.is_busy = True     # its worker is still reading the page
        self.verb('expireSend', runId=sample)
        self.assertFalse(self.manager.is_busy)
        # The worker gets as far as the question after the wait ended: there is none.
        task_runner.run_job(self.manager.started[-1], lambda: False, lambda **_: None)
        late = self.verb('askStatus', runId=sample)
        self.assertTrue(late.get('ended'), late)
        self.assertNotIn('nonce', late)
        self.assertEqual(self.asked(sample), 'expired')
        self.assertEqual(self.server.uploads, [])

    def later(self, seconds=121):
        """The engine's own elapsed-time clock moves on; the wall clock does not (or goes back)."""
        from time import monotonic
        start = monotonic()
        return patch.object(task_run_control, 'monotonic', create=True, side_effect=lambda: start + seconds + (monotonic() - start))

    def test_a_yes_after_two_minutes_is_refused_even_if_the_wall_clock_went_back(self):
        task = self.task(self.add())
        sample, question = self.page_question(task)
        with self.later(), patch.object(task_ledger, '_now', return_value=OLD_ASK):
            with self.assertRaisesRegex(TaskError, 'timed out'):
                self.confirm(question)
        self.assertEqual(self.asked(sample), 'expired')
        self.assertEqual(self.server.uploads, [])

    def test_a_stopping_worker_cannot_leave_an_answerable_question(self):
        task = self.task(self.add())
        prepared = self.verb('askSample', taskId=task['id'], sampleTarget={'path': self.path, 'compare': True})
        sample = prepared['runId']
        self.manager.is_busy = True

        def slow_stop():
            raise DesktopError('The owned worker is still stopping. Wait briefly, then retry.')

        with patch.object(self.manager, 'stop', side_effect=slow_stop):
            try:
                self.verb('expireSend', runId=sample)
            except (TaskError, DesktopError):
                pass
        self.assertEqual(self.asked(sample), 'expired', 'expiry is recorded before waiting for the worker')
        # The worker finishes its preparation after all: no question can come of it.
        self.manager.is_busy = False
        task_runner.run_job(self.manager.started[-1], lambda: False, lambda **_: None)
        late = self.verb('askStatus', runId=sample)
        self.assertNotIn('nonce', late)
        self.assertFalse(late.get('asks'))
        self.assertEqual(self.server.uploads, [])

    def test_an_old_yes_replayed_after_the_newer_yes_changes_nothing(self):
        task = self.task(self.add())
        sample, old = self.page_question(task)
        newer = self.verb('askStatus', runId=sample)
        self.confirm(newer)
        self.assertEqual(self.asked(sample), 'live')
        with self.assertRaises(TaskError):
            self.confirm(old)          # replayed after the newer yes went through
        self.assertEqual(self.asked(sample), 'live', 'no expiry, no revoke')
        self.assertNotIn('timed out', self.verb('status', runId=sample).get('reason') or '')
        self.assertEqual(self.work(sample)['done'], 1)
        self.assertEqual(len(self.server.uploads), 1)

    def test_an_old_yes_replayed_while_a_fresh_attempt_prepares_changes_nothing(self):
        task = self.task(self.add())
        sample, old = self.page_question(task)
        self.verb('cancelSend', runId=sample)      # the person said no; then asks again
        again = self.verb('askSample', taskId=task['id'], sampleTarget={'compareRunId': sample},
                          candidates=[{'model': task['model'], 'instruction': task['instruction']}])
        self.assertTrue(again['preparing'])
        self.manager.is_busy = True
        with self.assertRaises(TaskError):
            self.confirm(old)          # replayed while the fresh attempt is still preparing
        self.assertTrue(self.manager.is_busy, 'the fresh preparation is not stopped')
        self.assertNotEqual(self.asked(sample), 'expired')
        self.manager.is_busy = False
        task_runner.run_job(self.manager.started[-1], lambda: False, lambda **_: None)
        fresh = self.verb('askStatus', runId=sample)
        self.assertTrue(fresh['asks'])
        self.confirm(fresh)
        self.assertEqual(self.work(sample)['done'], 1)
        self.assertEqual(len(self.server.uploads), 1)

    def test_expiry_just_after_the_question_is_prepared_never_leaves_it_pending(self):
        task = self.task(self.add())
        prepared = self.verb('askSample', taskId=task['id'], sampleTarget={'path': self.path, 'compare': True})
        sample = prepared['runId']
        real = task_ledger.prepared_send

        def then_expire(*args, **kwargs):
            done = real(*args, **kwargs)
            self.verb('expireSend', runId=sample)   # main's deadline passes right after the rows are written
            return done

        with patch.object(task_ledger, 'prepared_send', side_effect=then_expire):
            task_runner.run_job(self.manager.started[-1], lambda: False, lambda **_: None)
        shown = self.verb('sampleResults', runId=sample)
        self.assertNotIn(shown['state'], ('preparing', 'asking', 'starting', 'running', 'queued', 'waiting'))
        self.assertIn('timed out', shown['reason'] or '')
        self.assertTrue(all(item['state'] != 'pending' for item in shown['items']))
        late = self.verb('askStatus', runId=sample)
        self.assertNotIn('nonce', late)
        self.assertEqual(self.server.uploads, [])

    def test_a_stale_yes_does_not_cancel_a_newer_page_question(self):
        task = self.task(self.add())
        sample, stale = self.page_question(task)
        fresh = self.verb('askStatus', runId=sample)
        self.assertNotEqual(fresh['nonce'], stale['nonce'])
        with self.assertRaises(TaskError):
            self.confirm(stale)
        self.assertEqual(self.asked(sample), 'asked', 'the newer question is still open')
        self.confirm(fresh)
        self.assertEqual(self.work(sample)['done'], 1)
        self.assertEqual(len(self.server.uploads), 1)

    def test_every_entry_point_says_when_a_question_is_about_one_page(self):
        task = self.task(self.add())
        prepared = self.verb('askSample', taskId=task['id'], sampleTarget={'path': self.path, 'compare': True})
        self.assertTrue(prepared['pageOnly'])
        task_runner.run_job(self.manager.started[-1], lambda: False, lambda **_: None)
        question = self.verb('askStatus', runId=prepared['runId'])
        self.assertTrue(question['pageOnly'])
        self.confirm(question)
        self.assertEqual(self.work(prepared['runId'])['done'], 1)
        # A page run interrupted before upload and resumed by its run id is still a page question.
        page_run = self.verb('askRun', taskId=task['id'], sampleRunId=prepared['runId'])
        self.assertTrue(page_run['pageOnly'])
        whole = self.verb('askRun', taskId=task['id'])
        self.assertFalse(whole.get('pageOnly'))

    def test_a_whole_run_question_has_no_two_minute_limit(self):
        task = self.task(self.add())
        run, question = self.prepare(ask='askRun', taskId=task['id'])
        with self.later():
            self.confirm(question)
        self.assertEqual(self.work(run)['done'], 1)
        with self.assertRaises(TaskError):
            self.verb('expireSend', runId=run)


class BrokenSendPlan(fixture.PolyscriptorFixture):
    """A page that cannot go is left out and counted in the question. A fault in MultiWell's own
    preparation is not a left-out page: the preparation stops, no question is asked, nothing leaves."""

    def pictures(self):
        corrupt = self.one / 'damaged.jpg'
        corrupt.write_bytes(b'not a picture')
        third = self.one / 'third.jpg'
        Image.new('RGB', (160, 100), 'white').save(third)
        task = self.verb('create', spec=spec(scope={'type': 'kind', 'kinds': ['image']},
                                             model=self.add()['models'][0]['ref'], output={'kind': 'read_text'}))
        return task, f'{fixture.ONE}/{third.name}'

    def test_a_page_that_cannot_go_is_left_out_of_the_question(self):
        task, _ = self.pictures()
        run, question = self.prepare(ask='askRun', count=2, taskId=task['id'])
        self.assertEqual([entry['items'] for entry in question['leftOut']], [1])
        self.assertIn('readable', question['leftOut'][0]['reason'])
        self.assertEqual(self.server.uploads, [])

    def test_a_fault_in_preparation_stops_before_the_question(self):
        task, broken = self.pictures()
        scope_for = read_text_consent.scope_for

        def faulty(info, page, revision, resolution):
            if page.item_id == broken:
                raise KeyError('synthetic preparation fault')
            return scope_for(info, page, revision, resolution)

        with patch.object(read_text_consent, 'scope_for', side_effect=faulty):
            prepared = self.verb('askRun', taskId=task['id'])
            self.assertTrue(prepared['preparing'])
            task_runner.run_job(self.manager.started[-1], lambda: False, lambda **_: None)
        run = prepared['runId']
        seen = self.verb('askStatus', runId=run)
        self.assertTrue(seen.get('ended'), seen)
        self.assertNotIn('nonce', seen)
        view = self.verb('status', runId=run)
        self.assertEqual(view['state'], 'stopped')
        self.assertIn('nothing was sent', view['reason'])
        self.assertIn('checking where the page would go', view['reason'])
        self.assertNotIn('synthetic', view['reason'])
        self.assertNotIn('KeyError', view['reason'])
        with indexes.using(VAULT):
            self.assertEqual(task_ledger.send_rows(run), [])
            self.assertIsNone(task_ledger.send_state(run))
        self.assertEqual(self.server.uploads, [])
