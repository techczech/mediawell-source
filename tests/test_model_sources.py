"""Model sources and what may leave this Mac.

Everything goes to fake servers on this Mac that record each connection, and to a fake of main's
broker. The keys are made-up markers. No real provider, LM Studio or Keychain is reached. The real
broker is in `BrokerContract`; the real worker process in `ThroughTheWorker`.
"""
import asyncio
import base64
import json
import logging
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import textwrap
import threading
import unittest
import time
from unittest import mock

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_task_runner import Base, ONE, ROOT, VAULT, write  # noqa: E402
from rag_worker.task_runner import vault_store  # noqa: E402
from rag_worker.vault_record import RecordStore  # noqa: E402
from rag_worker import task_input, task_models, task_execution as runner, task_sources  # noqa: E402
from rag_worker.task_models import THIS_MAC, UNKNOWN, ModelInfo, ModelRef, ModelRefused, ModelRequest, NeedsConfirmation, call_model, check_model_use, ModelUse  # noqa: E402
from rag_worker.task_store import TaskError  # noqa: E402

MARKER = 'sk-made-up-marker-7f3a9c'
OPENAI = {'source': 'openai', 'id': 'made-up-model'}
PNG = b'\x89PNG\r\n\x1a\n' + b'made-up picture'


class Recorder(ThreadingHTTPServer):
    """A server that writes down every connection, whatever comes of it."""
    daemon_threads = True
    NO_REPLY = object()

    def __init__(self, reply=None):
        self.connections, self.requests, self.reply, self.closed = 0, [], reply or self.answer, False
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def respond(self):
                body = self.rfile.read(int(self.headers.get('content-length') or 0))
                outer.requests.append({'method': self.command, 'path': self.path, 'headers': dict(self.headers.items()), 'body': body})
                response = outer.reply(self)
                if response is Recorder.NO_REPLY:
                    return
                status, value, *extra = response
                data = value if isinstance(value, bytes) else json.dumps(value).encode()
                self.send_response(status)
                for name, text in (extra[0] if extra else {}).items():
                    self.send_header(name, text)
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            do_GET = do_POST = respond
        super().__init__(('127.0.0.1', 0), Handler)
        threading.Thread(target=self.serve_forever, daemon=True).start()

    def get_request(self):
        self.connections += 1
        return super().get_request()

    @property
    def url(self):
        return f'http://127.0.0.1:{self.server_address[1]}'

    @staticmethod
    def answer(handler):
        return 200, {'choices': [{'message': {'content': 'Made by the service'}, 'finish_reason': 'stop'}]}

    def close(self):
        if self.closed:
            return
        self.closed = True
        self.shutdown()
        self.server_close()


class FakeMain(Recorder):
    """Main's side of the broker: it holds Local only and the keys."""

    def __init__(self):
        self.local_only, self.keys = {}, {}
        self.policy_revision = None
        super().__init__(self.access)

    def access(self, handler):
        if handler.path != '/model-access':
            return 403, {}
        asked = json.loads(self.requests[-1]['body'])
        local = self.local_only.get(asked['vaultId'], True)
        if asked['provider'] == 'read-text-policy':
            return 200, {'localOnly': local, 'services': [], **({} if local else {'revision': self.policy_revision})}
        key = self.keys.get(asked['provider'])
        return 200, {'localOnly': local, 'services': sorted(self.keys), **({'key': key} if key and not local else {})}


class Sources(Base):
    def setUp(self):
        super().setUp()
        self.main = FakeMain()
        self.provider = Recorder()
        self.lm = task_models._sources['lmstudio']
        self.lm.seen_at = None
        self.addCleanup(self.main.close)
        self.addCleanup(self.provider.close)
        for patch in (mock.patch.dict(os.environ, SESSION_SEARCH_SETTINGS_ORIGIN=self.main.url, SESSION_SEARCH_SETTINGS_TOKEN='made-up-token'),
                      mock.patch.dict(task_sources.BASES, {name: self.provider.url for name in task_sources.BASES})):
            patch.start()
            self.addCleanup(patch.stop)

    def open_vault(self, key=MARKER):
        self.main.local_only[VAULT] = False
        self.main.keys['openai'] = key

    def task(self, **changes):
        return self.verb('create', spec={'name': 'Describe', 'instruction': 'Describe it', 'model': OPENAI, 'output': {'kind': 'description'},
                                         'scope': {'type': 'vault'}, 'review': False} | changes)

    def prepared(self, answer):
        """Do what the worker would do for a preparation, then look as main does."""
        self.assertTrue(answer['preparing'])
        self.assertTrue(self.manager.started[-1]['prepare'])
        with vault_store(self.place()) as store:
            runner.prepare_send(store, answer['runId'], lambda: False, lambda **_: None)
        return self.verb('askStatus', runId=answer['runId'])

    def asked(self, task):
        asked = self.verb('askRun', taskId=task['id'])
        if asked.get('preparing'):
            asked = self.prepared(asked)
        self.assertTrue(asked['asks'])
        return asked

    def runs_started(self):
        return [job for job in self.manager.started if not job.get('prepare')]

    def confirm(self, asked):
        return self.verb('grantSend', runId=asked['runId'], nonce=asked['nonce'])

    def sends(self):
        return [row for row in self.provider.requests if row['method'] == 'POST']


class LocalOnlyTests(Sources):
    def test_a_local_only_vault_sends_nothing_and_offers_nothing(self):
        write(self.one, 'a.txt')
        self.main.keys['openai'] = MARKER
        task = self.task()
        self.assertEqual(self.verb('askRun', taskId=task['id']), {'asks': False})
        self.assertEqual(self.verb('run', taskId=task['id'])['state'], 'refused')
        self.assertEqual(self.runs_started(), [])
        self.assertEqual([row for row in self.verb('models')['models'] if row['source'] == 'openai'], [])
        with self.assertRaises(ModelRefused):
            call_model(ModelRef('openai', 'made-up-model'), ModelRequest('x', 'description', 'text', '.txt', lambda: b'x'), vault_id=VAULT)
        self.assertEqual(self.provider.connections, 0)

    def test_a_run_that_was_allowed_stops_when_local_only_comes_on(self):
        write(self.one, 'a.txt')
        write(self.one, 'b.txt')
        self.open_vault()
        task = self.task()
        self.confirm(self.asked(task))
        self.main.local_only[VAULT] = True
        status = self.work()
        self.assertEqual(status['state'], 'refused')
        self.assertIn('Local only', status['reason'])
        self.assertEqual(self.provider.connections, 0)

    def test_local_only_coming_on_between_the_check_and_the_send_stops_that_item(self):
        """main is asked again at the very last step, so a key cannot come from the earlier answer."""
        write(self.one, 'a.txt')
        self.open_vault()
        self.confirm(self.asked(self.task()))
        real = task_models.vault_access
        answers = []

        def flips(vault_id, provider=None):
            answers.append(provider)
            if provider is not None:
                self.main.local_only[VAULT] = True
            return real(vault_id, provider)
        with mock.patch('rag_worker.task_models.vault_access', flips):
            self.assertEqual(self.work()['state'], 'refused')
        self.assertIn('openai', answers)
        self.assertEqual(self.provider.connections, 0)

    def test_it_refuses_by_default(self):
        info = lambda runs, provider=None: ModelInfo('m', frozenset({'text'}), runs, provider)
        ref = ModelRef('openai', 'm')
        self.main.local_only[VAULT] = False
        for use in (ModelUse(VAULT, ref, info(UNKNOWN), 'text'), ModelUse(VAULT, ref, info('anything'), 'text'),
                    ModelUse(VAULT, ref, info(task_models.LEAVES), 'text'), ModelUse(VAULT, ref, info(task_models.LEAVES, 'Co'), 'text')):
            with self.assertRaises(ModelRefused):
                check_model_use(use)
        with self.assertRaises(NeedsConfirmation):      # no confirmation, whatever else is true
            check_model_use(ModelUse(VAULT, ref, info(task_models.LEAVES, 'Co'), 'text'))

    def test_when_main_cannot_be_asked_the_vault_is_local_only(self):
        self.open_vault()
        write(self.one, 'a.txt')
        task = self.task()
        with mock.patch.dict(os.environ, SESSION_SEARCH_SETTINGS_ORIGIN='http://127.0.0.1:9'):
            self.assertTrue(task_models.vault_access(VAULT).local_only)
            self.assertEqual(self.verb('run', taskId=task['id'])['state'], 'refused')
        with mock.patch.dict(os.environ, SESSION_SEARCH_SETTINGS_ORIGIN='http://192.168.1.2:80'):
            self.assertTrue(task_models.vault_access(VAULT).local_only)
        self.assertEqual(self.provider.connections, 0)

    def test_an_adapter_cannot_be_used_without_the_check(self):
        request = ModelRequest('x', 'description', 'text', '.txt', lambda: b'x')
        for name in task_sources.SERVICES:
            with self.assertRaises(ModelRefused):
                task_models._sources[name].call(ModelRef(name, 'm'), request)
        self.assertEqual(self.provider.connections, 0)


class ConfirmationTests(Sources):
    def test_a_run_cannot_start_without_a_confirmation(self):
        write(self.one, 'a.txt')
        self.open_vault()
        task = self.task()
        status = self.verb('run', taskId=task['id'])
        self.assertEqual(status['state'], 'paused')
        self.assertEqual(self.runs_started(), [])
        self.assertEqual(self.provider.connections, 0)

    def test_what_is_shown_is_what_goes(self):
        for n in range(3):
            write(self.one, f'{n}.txt')
        write(self.one, 'done.txt')
        write(self.one, 'picture.png', PNG)
        write(self.one, 'picture.heic', b'heic')
        write(self.one, 'talk.mp3', b'audio')
        self.open_vault()
        first = self.task(scope={'type': 'item', 'path': f'{ONE}/done.txt'})
        self.confirm(self.asked(first))
        self.work()
        self.assertEqual(len(self.sends()), 1)
        self.verb('edit', taskId=first['id'], changes={'scope': {'type': 'vault'}})
        task = self.verb('get', taskId=first['id'])
        asked = self.asked(task)
        self.assertEqual(asked['items'], 4, 'three texts and a picture; the one already done is not sent')
        self.assertEqual(asked['leftOut'], [{'reason': task_models.CANNOT_READ, 'items': 2}], 'the HEIC and the audio')
        self.assertEqual(asked['sends'], [{'company': 'OpenAI', 'model': 'made-up-model', 'items': 4, 'kinds': ['image', 'text']}])
        self.confirm(asked)
        status = self.work()
        self.assertEqual(len(self.sends()) - 1, asked['items'])
        self.assertEqual(status['sent'], asked['items'])
        self.assertEqual(status['skipped'], 1)
        reasons = {row['reason'] for row in self.verb('failures', runId=asked['runId'])['failures']}
        self.assertEqual(reasons, {'This model cannot read this kind of file.'})
        self.assertEqual(status['failed'], 2)

    def test_what_will_certainly_be_refused_is_not_counted(self):
        write(self.one, 'fits.txt', 'x' * task_models.MAX_PROMPT_CHARS)
        write(self.one, 'long.txt', 'x' * (task_models.MAX_PROMPT_CHARS + 1))
        write(self.one, 'long.html', '<html><body><p>' + 'x' * (task_models.MAX_PROMPT_CHARS + 1) + '</p></body></html>')
        write(self.one, 'fits.png', PNG)
        with open(self.one / 'large.png', 'wb') as stream:
            stream.write(PNG)
            stream.truncate(task_models.MAX_PICTURE_BYTES + 1)
        self.open_vault()
        write(self.one, 'huge.txt', 'x' * (4 * task_models.MAX_PROMPT_CHARS + 1))
        real, identified = RecordStore.identify, []

        def noted(store, rel):
            identified.append(rel.rsplit('/', 1)[-1])
            return real(store, rel)
        with mock.patch.object(RecordStore, 'identify', noted):
            asked = self.asked(self.task())
        self.assertNotIn('large.png', identified, 'its size decides it: nothing is read')
        self.assertNotIn('huge.txt', identified)
        self.assertIn('long.txt', identified)
        self.assertEqual(asked['items'], 2)
        self.assertEqual(asked['leftOut'], [{'reason': 'This item is too long for this model.', 'items': 3},
                                            {'reason': 'This picture is too large to send to this model.', 'items': 1}])
        self.confirm(asked)
        status = self.work()
        self.assertEqual((status['sent'], len(self.sends()), status['failed']), (2, 2, 4))

    def test_an_item_changed_after_the_yes_fails_alone_and_is_not_sent(self):
        write(self.one, 'a.txt', 'as confirmed')
        write(self.one, 'b.txt', 'as confirmed too')
        self.open_vault()
        self.confirm(self.asked(self.task()))
        write(self.one, 'a.txt', 'secret written later')
        status = self.work()
        self.assertEqual((status['state'], status['done'], status['failed'], status['sent']), ('finished', 1, 1, 1))
        self.assertEqual([row['reason'] for row in self.verb('failures', runId=status['runId'])['failures']], [runner.ITEM_CHANGED])
        self.assertEqual(len(self.sends()), 1)
        self.assertNotIn(b'secret written later', self.sends()[0]['body'])

    def test_a_change_while_the_question_is_open_is_not_sent(self):
        write(self.one, 'a.txt', 'as shown')
        self.open_vault()
        asked = self.asked(self.task())
        write(self.one, 'a.txt', 'not as shown')
        self.confirm(asked)
        status = self.work()
        self.assertEqual((status['failed'], status['sent'], self.provider.connections), (1, 0, 0))

    def test_a_preparation_stops_when_told_and_at_its_deadline(self):
        for n in range(5):
            write(self.one, f'{n}.txt')
        self.open_vault()
        task = self.task()
        answer = self.verb('askRun', taskId=task['id'])
        self.assertEqual((answer['preparing'], answer['view']['state']), (True, 'preparing'))
        run = answer['runId']
        looked = []

        def stop_after_two():
            looked.append(1)
            return len(looked) > 2
        with vault_store(self.place()) as store, mock.patch('rag_worker.task_execution.item_parts', side_effect=lambda *a, **k: task_input.ItemParts(b'x')) as read:
            runner.prepare_send(store, run, stop_after_two, lambda **_: None)
        self.assertEqual(read.call_count, 2)
        self.assertEqual(self.verb('status', runId=run)['state'], 'paused')
        answer = self.verb('askRun', taskId=task['id'])
        self.assertTrue(answer['preparing'])
        with vault_store(self.place()) as store, mock.patch('rag_worker.task_execution.item_parts', side_effect=AssertionError('read past the deadline')):
            runner.prepare_send(store, answer['runId'], lambda: False, lambda **_: None, seconds=-1)
        status = self.verb('status', runId=answer['runId'])
        self.assertEqual((status['state'], status['reason']), ('paused', runner.PREPARE_LATE))
        answer = self.verb('askRun', taskId=task['id'])
        looked.clear()

        def stop_on_the_last_look():
            looked.append(1)
            return len(looked) > 5
        with vault_store(self.place()) as store, mock.patch('rag_worker.task_execution.item_parts', side_effect=lambda *a, **k: task_input.ItemParts(b'x')):
            runner.prepare_send(store, answer['runId'], stop_on_the_last_look, lambda **_: None)
        self.assertEqual(self.verb('status', runId=answer['runId'])['state'], 'paused', 'late work asks nothing')
        self.assertEqual(self.provider.connections, 0)

    def test_one_job_at_a_time_says_so_at_once(self):
        write(self.one, 'a.txt')
        self.open_vault()
        task = self.task()
        self.manager.started.append({'run_id': 'another run'})
        self.manager.is_busy = True
        with self.assertRaisesRegex(TaskError, 'Another task is running'):
            self.verb('askRun', taskId=task['id'])

    def test_cancel_sends_nothing_and_the_next_run_asks_again(self):
        write(self.one, 'a.txt')
        self.open_vault()
        task = self.task()
        asked = self.asked(task)
        view = self.verb('cancelSend', runId=asked['runId'])
        self.assertEqual(view['state'], 'stopped')
        self.assertEqual(self.runs_started(), [])
        with self.assertRaises(TaskError):
            self.confirm(asked)
        self.assertEqual(self.provider.connections, 0)
        again = self.asked(task)
        self.assertNotEqual(again['nonce'], asked['nonce'])
        self.confirm(again)
        self.work()
        self.assertEqual(len(self.sends()), 1)
        self.verb('edit', taskId=task['id'], changes={'instruction': 'Describe it again'})
        self.asked(self.verb('get', taskId=task['id']))     # a second run asks

    def test_a_confirmation_cannot_be_replayed_or_moved(self):
        write(self.one, 'a.txt')
        self.open_vault()
        one, other = self.task(), self.task(name='Other')
        first, second = self.asked(one), self.asked(other)
        with self.assertRaises(TaskError):
            self.verb('grantSend', runId=second['runId'], nonce=first['nonce'])
        self.assertEqual(self.runs_started(), [])
        first = self.asked(one)
        for forged in ('0' * 64, None, 7):
            with self.assertRaises(TaskError):
                self.verb('grantSend', runId=first['runId'], nonce=forged)
        first = self.asked(one)
        self.confirm(first)
        with self.assertRaises(TaskError):
            self.confirm(first)
        self.assertEqual(len(self.runs_started()), 1)
        self.work()
        with self.assertRaises(TaskError):
            self.confirm(first)
        self.assertEqual(len(self.sends()), 1)

    def test_pausing_a_queued_run_takes_back_its_yes(self):
        write(self.one, 'a.txt')
        self.open_vault()
        task = self.task()
        asked = self.asked(task)
        self.manager.started.append({'run_id': 'another run'})
        self.manager.is_busy = True
        status = self.confirm(asked)
        self.assertEqual(status['state'], 'queued')
        self.assertEqual(self.verb('askRun', taskId=task['id']), {'asks': False}, 'still confirmed while it waits its turn')
        self.verb('pause', runId=status['runId'])
        self.manager.is_busy = False
        self.assertTrue(self.asked(task)['asks'])

    def test_a_changed_scope_or_task_voids_the_question(self):
        write(self.one, 'a.txt')
        self.open_vault()
        task = self.task()
        for change in ({'scope': {'type': 'folder', 'path': ONE}}, {'instruction': 'Something else'}, {'model': {'source': 'anthropic', 'id': 'made-up'}}):
            asked = self.asked(self.verb('get', taskId=task['id']))
            self.verb('edit', taskId=task['id'], changes=change)
            with self.assertRaises(TaskError):
                self.confirm(asked)
        self.assertEqual(self.runs_started(), [])
        self.assertEqual(self.provider.connections, 0)

    def test_the_task_changing_after_the_yes_stops_the_send(self):
        write(self.one, 'a.txt')
        self.open_vault()
        task = self.task()
        self.confirm(self.asked(task))
        self.verb('edit', taskId=task['id'], changes={'scope': {'type': 'folder', 'path': ONE}})
        status = self.work()
        self.assertEqual(status['state'], 'refused')
        self.assertEqual(self.provider.connections, 0)

    def test_text_that_differs_from_what_the_question_counted_fails_that_item_alone(self):
        write(self.one, 'a.txt')
        write(self.one, 'b.txt')
        self.open_vault()
        self.confirm(self.asked(self.task()))
        real = task_input.item_content
        changed = lambda store, identity, keep=False: b'other words' if identity.path.endswith('a.txt') else real(store, identity, keep=keep)
        with mock.patch('rag_worker.task_input.item_content', changed):
            status = self.work()
        self.assertEqual((status['state'], len(self.sends())), ('finished', 1))
        self.assertNotIn(b'other words', b''.join(str(row).encode() for row in self.provider.requests))
        self.assertEqual([row['reason'] for row in self.verb('failures', runId=status['runId'])['failures']], [runner.TEXT_CHANGED])

    def test_a_question_from_before_digests_were_kept_sends_no_text(self):
        write(self.one, 'a.txt')
        self.open_vault()
        asked = self.asked(self.task())
        with mock.patch('rag_worker.task_ledger.send_content_digest', return_value=None):
            self.confirm(asked)
            status = self.work()
        self.assertEqual(len(self.sends()), 0)
        self.assertEqual(status['state'], 'finished')

    def test_an_item_leaving_a_tag_scope_after_the_yes_is_not_sent(self):
        write(self.one, 'a.txt')
        store = self.store()
        record = store.create(store.identify(f'{ONE}/a.txt'))
        record.set_tags(['send'])
        store.save(record)
        self.open_vault()
        self.confirm(self.asked(self.task(scope={'type': 'tag', 'tag': 'send'})))
        record = store.load(f'{ONE}/a.txt')
        record.set_tags([])
        store.save(record)
        self.assertEqual(self.work()['state'], 'refused')
        self.assertEqual(self.provider.connections, 0)

    def test_a_file_added_after_the_yes_is_not_sent(self):
        write(self.one, 'a.txt')
        self.open_vault()
        self.confirm(self.asked(self.task()))
        write(self.one, 'b.txt')
        self.assertEqual(self.work()['total'], 1)
        self.assertEqual(len(self.sends()), 1)

    def test_a_run_that_stops_short_asks_again_for_what_is_left(self):
        for name in 'abc':
            write(self.one, f'{name}.txt')
        self.open_vault()
        task = self.task()
        self.confirm(self.asked(task))
        answers = iter([Recorder.answer(None), (429, {'error': 'slow down'})])
        self.provider.reply = lambda handler: next(answers)
        status = self.work()
        self.assertEqual(status['state'], 'waiting')
        self.provider.reply = Recorder.answer
        self.assertIsNone(self.verb('tick', idleSeconds=0)['started'], 'a clock does not carry on sending')
        self.assertEqual(self.verb('status', runId=status['runId'])['state'], 'paused')
        asked = self.asked(task)
        self.assertEqual((asked['runId'], asked['items']), (status['runId'], 2))
        self.confirm(asked)
        self.assertEqual(self.work()['state'], 'finished')
        self.assertEqual(len(self.sends()), 4)

    def test_an_item_outside_the_confirmation_is_refused_at_the_last_step(self):
        write(self.one, 'a.txt')
        write(self.one, 'b.txt')
        self.open_vault()
        asked = self.asked(self.task())
        self.confirm(asked)
        with mock.patch('rag_worker.task_ledger.claim_send', return_value=False):
            self.assertEqual(self.work()['state'], 'refused')
        self.assertEqual(self.provider.connections, 0)

    def test_a_schedule_never_sends(self):
        write(self.one, 'a.txt')
        self.open_vault()
        task = self.task(schedule='now')
        self.assertIsNone(self.verb('tick', idleSeconds=9999)['started'])
        self.assertEqual(self.runs_started(), [])
        self.assertIsNone(self.verb('tick', idleSeconds=9999)['started'])
        self.assertEqual(self.verb('list')[0]['lastRun']['state'], 'paused')
        self.assertEqual(self.provider.connections, 0)
        self.confirm(self.asked(task))
        self.assertEqual(len(self.runs_started()), 1)

    def test_a_sample_asks_and_counts_only_what_leaves(self):
        for n in range(7):
            write(self.one, f'{n}.txt')
        self.open_vault()
        task = self.task()
        columns = [{'model': OPENAI, 'instruction': 'One'}, {'model': {'source': 'fake', 'id': 'reader'}, 'instruction': 'Two'}]
        asked = self.prepared(self.verb('askSample', taskId=task['id'], candidates=columns))
        self.assertEqual(asked['items'], 5)
        self.confirm(asked)
        self.assertEqual(self.work()['state'], 'finished')
        self.assertEqual(len(self.sends()), 5)
        self.assertEqual(len(self.model.seen), 5)
        self.assertEqual(self.records(), [])
        self.assertTrue(self.prepared(self.verb('askSample', taskId=task['id']))['asks'], 'every try asks')


class PagesAndFramesTests(Sources):
    """A PDF's pages and a video's frames go the same way as any item: counted, proved, and spent once."""

    def test_a_pdf_with_a_scanned_page_is_counted_as_one_item_and_goes_as_words_and_a_picture(self):
        from test_vault_search import pdf_with_scan
        write(self.one, 'mixed.pdf', pdf_with_scan())
        self.open_vault()
        asked = self.asked(self.task())
        self.assertEqual((asked['items'], asked['sends'][0]['kinds']), (1, ['pdf']))
        self.confirm(asked)
        status = self.work()
        self.assertEqual((status['state'], status['sent'], len(self.sends())), ('finished', 1, 1))
        parts = json.loads(self.sends()[0]['body'])['messages'][0]['content']
        self.assertIn('[Page 2: a scanned page, given as picture 1.]', parts[0]['text'])
        self.assertTrue(parts[1]['image_url']['url'].startswith('data:image/jpeg;base64,'))
        self.assertNotIn(b'%PDF', base64.b64decode(parts[1]['image_url']['url'].split(',', 1)[1]))

    def test_pages_that_come_out_differently_from_what_was_counted_are_not_sent(self):
        from test_vault_search import pdf_with_scan
        write(self.one, 'mixed.pdf', pdf_with_scan())
        self.open_vault()
        self.confirm(self.asked(self.task()))
        real = task_input._pdf_parts

        def other(store, identity, pictures):
            made = real(store, identity, pictures)
            return task_input.ItemParts(made.words, (task_models.Picture(b'another picture'),))
        with mock.patch('rag_worker.task_input._pdf_parts', other):
            status = self.work()
        self.assertEqual((status['failed'], status['sent'], len(self.sends())), (1, 0, 0))
        self.assertEqual(self.verb('failures', runId=status['runId'])['failures'][0]['reason'], runner.TEXT_CHANGED)

    def test_a_damaged_pdf_is_left_out_of_the_question_with_its_reason(self):
        from test_vault_search import text_pdf
        write(self.one, 'bad.pdf', b'%PDF-1.4\n' + os.urandom(600))
        write(self.one, 'good.pdf', text_pdf('a page of perfectly good words'))
        self.open_vault()
        asked = self.asked(self.task())
        self.assertEqual(asked['items'], 1)
        self.assertEqual(asked['leftOut'], [{'reason': task_input.UNREADABLE, 'items': 1}])

    def test_a_pdf_whose_text_cannot_be_encoded_is_left_out_on_its_own(self):
        from test_vault_search import text_pdf
        write(self.one, 'odd.pdf', text_pdf('odd words'))
        write(self.one, 'good.pdf', text_pdf('a page of perfectly good words'))
        self.open_vault()
        real = task_input.open_pdf

        class Lone:
            def __init__(self, pages):
                self.pages = pages
            def __enter__(self):
                self.inner = self.pages.__enter__()
                return self
            def __exit__(self, *exc):
                return self.pages.__exit__(*exc)
            def __getattr__(self, name):
                return getattr(self.inner, name)
            def text(self, number):
                return 'a lone surrogate \ud800 from the reader'

            def scanned(self, number):
                return False

        def opened(store, identity, *args, **kwargs):
            pages = real(store, identity, *args, **kwargs)
            return Lone(pages) if identity.path.endswith('odd.pdf') else pages

        with mock.patch.object(task_input, 'open_pdf', side_effect=opened):
            asked = self.asked(self.task())
        self.assertEqual(asked['items'], 1)
        self.assertEqual(asked['leftOut'], [{'reason': task_input.UNREADABLE, 'items': 1}])

    def test_a_fault_in_getting_ready_to_send_asks_nothing_and_sends_nothing(self):
        write(self.one, 'a.txt', b'words to describe')
        write(self.one, 'b.txt', b'more words to describe')
        self.open_vault()
        real = task_input.item_parts

        def faulty(store, identity, **options):
            if identity.path.endswith('b.txt'):
                raise KeyError('synthetic preparation fault')
            return real(store, identity, **options)

        answer = self.verb('askRun', taskId=self.task()['id'])
        with mock.patch.object(runner, 'item_parts', side_effect=faulty):
            seen = self.prepared(answer)
        self.assertTrue(seen.get('ended'), seen)
        self.assertNotIn('nonce', seen)
        self.assertEqual(seen['view']['state'], 'stopped')
        self.assertIn('What failed: reading the item to see what would be sent.', seen['view']['reason'])
        self.assertNotIn('synthetic', seen['view']['reason'])
        self.assertEqual(self.runs_started(), [])
        self.assertEqual(self.sends(), [])

    def test_every_service_shape_takes_several_pictures(self):
        pictures = [('image/jpeg', 'b25l'), ('image/jpeg', 'dHdv')]
        self.assertEqual(len(task_sources._chat('m', 'w', pictures)['messages'][0]['content']), 3)
        self.assertEqual([part['type'] for part in task_sources._anthropic('m', 'w', pictures)['messages'][0]['content']], ['image', 'image', 'text'])
        self.assertEqual(len(task_sources._google('m', 'w', pictures)['contents'][0]['parts']), 3)

    def test_a_text_model_in_lm_studio_reads_pdfs_and_not_video(self):
        self.assertIn('pdf', task_models.READS_ALONE)
        self.assertNotIn('video', task_models.READS_ALONE)


class KeyTests(Sources):
    def scan(self, *also):
        """Every file the run made, for the marker, in plain bytes."""
        found = []
        for path in self.base_path.rglob('*'):
            if path.is_file() and MARKER.encode() in path.read_bytes():
                found.append(str(path))
        found += [text for text in also if MARKER in text]
        self.assertEqual(found, [])

    def test_the_key_goes_in_a_header_and_nowhere_else(self):
        write(self.one, 'a.txt')
        self.open_vault()
        logs = []

        class Hold(logging.Handler):
            def emit(self, record):
                logs.append(record.getMessage())
        hold = Hold()
        logging.getLogger().addHandler(hold)
        self.addCleanup(logging.getLogger().removeHandler, hold)
        previous = logging.getLogger().level
        logging.getLogger().setLevel(logging.DEBUG)
        self.addCleanup(logging.getLogger().setLevel, previous)
        task = self.task()
        asked = self.asked(task)
        self.confirm(asked)
        status = self.work()
        self.assertEqual(status['state'], 'finished')
        sent = self.sends()[0]
        self.assertEqual(sent['headers']['Authorization'], f'Bearer {MARKER}')
        self.assertNotIn(MARKER, sent['path'])
        self.assertNotIn(MARKER.encode(), sent['body'])
        self.scan(json.dumps(status), json.dumps(asked), *logs)

    def test_a_provider_that_echoes_the_key_is_not_believed(self):
        write(self.one, 'a.txt')
        self.open_vault()
        for code in (400, 401, 429, 500):
            self.provider.reply = lambda handler: (code, {'error': f'bad key {MARKER} {handler.headers}'})
            task = self.task(name=f'Run {code}')
            self.confirm(self.asked(task))
            status = self.work()
            self.scan(json.dumps(status), json.dumps(self.verb('failures', runId=status['runId'])))

    def test_an_answer_with_the_key_in_it_is_not_kept(self):
        write(self.one, 'a.txt')
        self.open_vault()
        self.provider.reply = lambda handler: (200, {'choices': [{'message': {'content': f'Your key is {MARKER}'}}]})
        self.confirm(self.asked(self.task()))
        self.assertEqual(self.work()['failed'], 1)
        self.scan()

    def test_nothing_about_a_key_is_written_and_the_record_names_the_provider(self):
        write(self.one, 'a.txt')
        self.open_vault()
        task = self.task()
        self.confirm(self.asked(task))
        self.work()
        entry = self.store().load(f'{ONE}/a.txt').machine_entry('description')['active']
        self.assertEqual((entry['provider'], entry['model'], entry['instruction_version']), ('OpenAI', 'made-up-model', task['label']))
        self.assertRegex(entry['generated_at'], r'^\d{4}-\d{2}-\d{2}T')
        self.assertEqual(set(entry), {'id', 'text', 'model', 'provider', 'instruction_version', 'input_digest', 'generated_at'})
        self.scan()

    def test_addresses_are_fixed_in_code(self):
        source = (ROOT / 'rag_worker/task_sources.py').read_text()
        self.assertNotIn('os.environ', source)
        self.assertNotIn('config(', source)
        for address in ('https://api.openai.com', 'https://openrouter.ai', 'https://api.anthropic.com', 'https://generativelanguage.googleapis.com'):
            self.assertIn(f"'{address}'", source)
        self.assertEqual(task_sources.LM_STUDIO_ORIGIN, 'http://127.0.0.1:1234')

    def test_a_redirect_is_not_followed(self):
        elsewhere = Recorder()
        self.addCleanup(elsewhere.close)
        write(self.one, 'a.txt')
        self.open_vault()
        self.provider.reply = lambda handler: (307, b'', {'Location': elsewhere.url + '/stolen'})
        self.confirm(self.asked(self.task()))
        self.assertEqual(self.work()['state'], 'waiting')
        self.assertEqual(elsewhere.connections, 0)
        self.assertEqual(task_sources.check_key('openai', MARKER), 'unknown')
        self.assertEqual(elsewhere.connections, 0)

    def test_saving_a_key_sends_the_key_alone_to_its_company(self):
        self.provider.reply = lambda handler: (200, {'data': []})
        self.assertEqual(task_sources.check_key('openrouter', MARKER), 'accepted')
        self.assertEqual(self.provider.requests[-1]['path'], '/api/v1/auth/key')
        self.assertEqual(self.provider.requests[-1]['body'], b'')
        for status, answer in ((401, 'refused'), (403, 'refused'), (500, 'unknown')):
            self.provider.reply = lambda handler: (status, {'error': MARKER})
            self.assertEqual(task_sources.check_key('openai', MARKER), answer)
        self.assertEqual(task_sources.check_key('elsewhere', MARKER), 'unknown')

    def test_no_key_means_not_offered_and_not_ready(self):
        self.main.local_only[VAULT] = False
        self.provider.reply = lambda handler: (200, {'data': [{'id': 'made-up-model'}, {'id': 'text-embedding-made-up'}, {'id': '../escape'}]})
        self.assertEqual([row for row in self.verb('models')['models'] if row['runs'] != THIS_MAC], [])
        self.assertEqual(self.provider.connections, 0)
        self.main.keys['openai'] = MARKER
        offered = [row for row in self.verb('models', kind='image')['models'] if row['runs'] != THIS_MAC]
        self.assertEqual([(row['source'], row['id'], row['provider'], row['runs']) for row in offered], [('openai', 'made-up-model', 'OpenAI', 'leaves-this-mac')])
        self.assertEqual(self.verb('models', kind='audio')['models'], [])
        del self.main.keys['openai']
        self.assertEqual([row for row in self.verb('models')['models'] if row['runs'] != THIS_MAC], [], 'removing a key stops the offer')
        write(self.one, 'a.txt')
        task = self.task()
        self.assertTrue(self.asked(task)['asks'])


class AdapterTests(Sources):
    SHAPES = {
        'openai': ('/v1/chat/completions', ('Authorization', f'Bearer {MARKER}'), {'choices': [{'message': {'content': 'Said'}, 'finish_reason': 'stop'}]}),
        'openrouter': ('/api/v1/chat/completions', ('Authorization', f'Bearer {MARKER}'), {'choices': [{'message': {'content': 'Said'}, 'finish_reason': 'stop'}]}),
        'anthropic': ('/v1/messages', ('x-api-key', MARKER), {'content': [{'type': 'text', 'text': 'Said'}], 'stop_reason': 'end_turn'}),
        'google': ('/v1beta/models/made-up%2Fmodel:generateContent', ('x-goog-api-key', MARKER), {'candidates': [{'content': {'parts': [{'text': 'Said'}]}, 'finishReason': 'STOP'}]}),
    }

    def test_each_service_is_reached_at_its_own_path_with_its_own_header(self):
        write(self.one, 'a.png', PNG)
        self.main.local_only[VAULT] = False
        for name, (path, (header, value), reply) in self.SHAPES.items():
            self.provider.requests.clear()
            self.main.keys = {name: MARKER}
            self.provider.reply = lambda handler: (200, reply)
            task = self.task(name=name, model={'source': name, 'id': 'made-up/model'})
            self.confirm(self.asked(task))
            self.assertEqual(self.work()['done'], 1, name)
            sent = self.sends()[0]
            self.assertEqual(sent['path'], path)
            self.assertEqual(sent['headers'][header], value)
            self.assertIn(base64.b64encode(PNG), sent['body'])
            record = self.store().load(f'{ONE}/a.png')
            self.assertEqual(record.machine_entry('description')['active']['provider'], task_sources.SERVICES[name].company)
            for path_ in self.record.rglob('*.md'):
                if '_multiwell' not in path_.parts:
                    path_.unlink()

    def test_a_cut_off_answer_is_not_kept(self):
        write(self.one, 'a.txt')
        self.open_vault()
        self.provider.reply = lambda handler: (200, {'choices': [{'message': {'content': 'Half'}, 'finish_reason': 'length'}]})
        self.confirm(self.asked(self.task()))
        self.assertEqual(self.work()['failed'], 1)


class RecognitionExchangeProof(unittest.TestCase):
    origin = 'https://reader.invalid'

    def test_guarded_sync_exchange_preserves_refusal_redirect_and_stop(self):
        from rag_worker.read_text_consent import StopRequested

        requests, bodies_read = [], []

        class UnreadBody(httpx.SyncByteStream):
            def __iter__(self):
                bodies_read.append(status)
                yield b'{}'

        def send(request):
            requests.append((request.method, request.url.path))
            return httpx.Response(status, headers=headers, stream=UnreadBody())

        def check():
            if stopped:
                raise StopRequested

        transport = httpx.MockTransport(send)
        stopped = False
        status, headers = 403, {'Content-Encoding': 'gzip'}
        self.assertEqual(task_sources._exchange(self.origin, 'POST', '/job', check=check, transport=transport), (403, None))
        status, headers = 307, {'Location': '/elsewhere'}
        with self.assertRaises(task_sources._NoAnswer):
            task_sources._exchange(self.origin, 'GET', '/job', check=check, transport=transport)
        stopped = True
        with self.assertRaises(StopRequested):
            task_sources._exchange(self.origin, 'GET', '/job', check=check, transport=transport)
        self.assertEqual(requests, [('POST', '/job'), ('GET', '/job')])
        self.assertEqual(bodies_read, [])

    def test_polyscriptor_keeps_its_raw_bound_and_never_reads_a_refusal(self):
        from rag_worker import polyscriptor

        requests, bodies_read = [], []

        class Reply(httpx.AsyncByteStream):
            async def __aiter__(self):
                bodies_read.append(status)
                yield b'"' + b'a' * (2 * 1024 * 1024) + b'"'

        async def send(request):
            requests.append((request.method, request.url.path))
            return httpx.Response(status, headers=headers, stream=Reply())

        async def probe():
            nonlocal status, headers
            async with polyscriptor._client(transport=httpx.MockTransport(send)) as client:
                status, headers = 403, {'Content-Encoding': 'gzip'}
                result = await polyscriptor._exchange(client, self.origin, 'POST', '/job', submission=True)
                self.assertEqual(result, (403, None))
                status, headers = 307, {'Location': '/elsewhere'}
                with self.assertRaises(polyscriptor.ExchangeFailed):
                    await polyscriptor._exchange(client, self.origin, 'GET', '/job')
                status, headers = 200, {}
                with self.assertRaises(polyscriptor.ExchangeFailed):
                    await polyscriptor._exchange(client, self.origin, 'GET', '/job')

        status, headers = None, None
        asyncio.run(probe())
        self.assertEqual(requests, [('POST', '/job'), ('GET', '/job'), ('GET', '/job')])
        self.assertEqual(bodies_read, [200])


class DeadlineTests(unittest.TestCase):
    def trickle(self, first, then):
        """A server that sends `first` at once, then `then` a byte at a time for far longer than the
        test, and says when the other end has closed the connection."""
        listener = socket.create_server(('127.0.0.1', 0))
        self.addCleanup(listener.close)
        closed = threading.Event()

        def serve():
            connection, _ = listener.accept()
            with connection:
                connection.recv(65536)
                try:
                    connection.sendall(first)
                    for _ in range(600):
                        connection.sendall(then)
                        time.sleep(.01)
                except OSError:
                    closed.set()
        threading.Thread(target=serve, daemon=True).start()
        return f'http://127.0.0.1:{listener.getsockname()[1]}', closed

    def check(self, first, then):
        before = threading.active_count()
        url, closed = self.trickle(first, then)
        started = time.monotonic()
        with self.assertRaises(task_sources._NoAnswer):
            task_sources._exchange(url, 'GET', '/', seconds=.4)
        self.assertLess(time.monotonic() - started, 1.2)
        self.assertTrue(closed.wait(2), 'the connection was left open')
        time.sleep(.05)
        self.assertLessEqual(threading.active_count(), before, 'a thread was left behind')

    def test_a_trickled_body_is_cut_off_and_its_connection_closed(self):
        self.check(b'HTTP/1.1 200 OK\r\nContent-Length: 100000\r\n\r\n', b'x')

    def test_trickled_headers_are_cut_off_and_their_connection_closed(self):
        self.check(b'HTTP/1.1 200 OK\r\nX-Slow: ', b'y')


class LMStudioTests(Sources):
    def serve(self, models):
        server = Recorder(lambda handler: (200, {'data': models}) if handler.command == 'GET' else Recorder.answer(handler))
        self.addCleanup(server.close)
        patch = mock.patch.object(task_sources, 'LM_STUDIO_ORIGIN', server.url)
        patch.start()
        self.addCleanup(patch.stop)
        self.lm.seen_at = None
        return server

    def test_it_is_listed_only_while_it_runs_and_reports_models(self):
        server = self.serve([{'id': 'made-up-vision', 'type': 'vlm', 'state': 'loaded'}, {'id': 'made-up-text', 'type': 'llm', 'state': 'loaded'},
                             {'id': 'made-up-resting', 'type': 'llm', 'state': 'not-loaded'}, {'id': 'made-up-embed', 'type': 'embeddings', 'state': 'loaded'}])
        offered = self.verb('models')
        rows = {row['id']: row for row in offered['models'] if row['source'] == 'lmstudio'}
        self.assertEqual(offered['states']['lmstudio'], 'running')
        self.assertEqual(set(rows), {'made-up-vision', 'made-up-text'})
        self.assertIn('image', rows['made-up-vision']['reads'])
        self.assertNotIn('image', rows['made-up-text']['reads'])
        self.assertEqual(rows['made-up-text']['runs'], THIS_MAC)
        self.assertEqual(rows['made-up-text']['name'], 'made-up-text')
        self.assertEqual([row['id'] for row in self.verb('models', kind='image')['models'] if row['source'] == 'lmstudio'], ['made-up-vision'])
        server.close()
        self.lm.seen_at = None
        offered = self.verb('models')
        self.assertEqual(offered['states']['lmstudio'], 'not-running')
        self.assertEqual([row for row in offered['models'] if row['source'] == 'lmstudio'], [])

    def test_a_run_waits_when_it_is_not_running(self):
        write(self.one, 'a.txt')
        with mock.patch.object(task_sources, 'LM_STUDIO_ORIGIN', 'http://127.0.0.1:9'):
            self.lm.seen_at = None
            task = self.task(model={'source': 'lmstudio', 'id': 'made-up-text'})
            status = self.verb('run', taskId=task['id'])
        self.assertEqual(status['state'], 'waiting')
        self.assertEqual(status['reason'], task_sources.NOT_RUNNING)

    def test_a_model_there_runs_without_any_key_or_question_and_stays_here(self):
        write(self.one, 'a.txt', 'made-up words')
        server = self.serve([{'id': 'made-up-text', 'type': 'llm', 'state': 'loaded'}])
        task = self.task(model={'source': 'lmstudio', 'id': 'made-up-text'})
        self.assertEqual(self.verb('askRun', taskId=task['id']), {'asks': False})
        self.verb('run', taskId=task['id'])
        self.assertEqual(self.work()['done'], 1)
        posts = [row for row in server.requests if row['method'] == 'POST']
        self.assertEqual(len(posts), 1)
        self.assertNotIn('Authorization', posts[0]['headers'])
        self.assertEqual(self.provider.connections, 0)
        self.assertEqual(self.main.requests, [], 'main was not asked: no key is involved')
        entry = self.store().load(f'{ONE}/a.txt').machine_entry('description')['active']
        self.assertNotIn('provider', entry)
        self.assertEqual(entry['model'], 'made-up-text (LM Studio)')

    def test_an_address_off_this_mac_is_refused(self):
        write(self.one, 'a.txt')
        for address in ('http://192.168.1.2:1234', 'http://localhost:1234', 'https://127.0.0.1:1234', 'http://127.0.0.1.example.com:1234',
                        'http://user@127.0.0.1:1234', 'http://127.0.0.1:1234/path', 'http://8.8.8.8:1234', 'http://[::ffff:8.8.8.8]:1234'):
            with mock.patch.object(task_sources, 'LM_STUDIO_ORIGIN', address), mock.patch('rag_worker.model_exchange.httpx.Client', side_effect=AssertionError(address)):
                self.lm.seen_at = None
                with self.assertRaises(ModelRefused):
                    self.lm.info(ModelRef('lmstudio', 'm'))
                self.assertEqual(self.lm.state(), 'not-running')
                with self.assertRaises(ModelRefused):
                    call_model(ModelRef('lmstudio', 'm'), ModelRequest('x', 'description', 'text', '.txt', lambda: b'x'), vault_id=VAULT)
        for address in ('http://127.0.0.1:1234', 'http://[::1]:1234'):
            self.assertEqual(task_sources.loopback_origin(address), address)

    def test_it_cannot_redirect_an_item_off_this_mac(self):
        elsewhere = Recorder()
        self.addCleanup(elsewhere.close)
        write(self.one, 'a.txt')
        server = self.serve([{'id': 'made-up-text', 'type': 'llm', 'state': 'loaded'}])
        server.reply = lambda handler: (200, {'data': [{'id': 'made-up-text'}]}) if handler.command == 'GET' else (307, b'', {'Location': elsewhere.url})
        self.verb('run', taskId=self.task(model={'source': 'lmstudio', 'id': 'made-up-text'})['id'])
        self.assertEqual(self.work()['failed'], 1)
        self.assertEqual(elsewhere.connections, 0)

    def test_a_multiwell_model_makes_no_connection_at_all(self):
        write(self.one, 'a.txt')
        ref = ModelRef('multiwell', 'generation')
        request = ModelRequest('x', 'description', 'text', '.txt', lambda: b'x')
        with mock.patch('rag_worker.desktop_models.model_state', return_value={'status': 'ready', 'packages_ready': True}), \
                mock.patch('rag_worker.desktop_inference.local_generate', return_value={'text': 'Said'}):
            self.assertEqual(call_model(ref, request, vault_id=VAULT).result.text, 'Said')
        self.assertEqual((self.provider.connections, self.main.connections), (0, 0))


class BrokerContract(unittest.TestCase):
    """The real broker in Node, with a fake keychain and vault store, against the real client."""

    def test_the_engine_and_main_agree(self):
        from tests.engine_test_tools import COMMAND, require_tool

        node = require_tool(self, 'node')
        env = {key: value for key, value in os.environ.items() if key != 'ELECTRON_RUN_AS_NODE'}
        broker = subprocess.Popen([node, str(ROOT / 'desktop/tests/fixtures/model-broker.mjs'), VAULT, MARKER], env=env, cwd=ROOT,
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        self.addCleanup(broker.stdout.close)
        self.addCleanup(broker.wait)
        self.addCleanup(broker.stdin.close)
        address = broker.stdout.readline().split()
        if len(address) != 2:
            self.fail(f'Node broker fixture failed to start. Run {COMMAND}.')
        origin, token = address
        with mock.patch.dict(os.environ, SESSION_SEARCH_SETTINGS_ORIGIN=origin, SESSION_SEARCH_SETTINGS_TOKEN=token):
            access = task_models.vault_access(VAULT, 'openai')
            self.assertEqual((access.local_only, access.key, access.services), (False, MARKER, frozenset({'openai'})))
            self.assertIsNone(task_models.vault_access(VAULT).key)
            self.assertTrue(task_models.vault_access('b' * 32, 'openai').local_only)
            self.assertIsNone(task_models.vault_access('b' * 32, 'openai').key)
            self.assertIsNone(task_models.vault_access(None, 'openai').key)
            self.assertEqual(task_models.vault_access(None).services, frozenset({'openai'}))
        with mock.patch.dict(os.environ, SESSION_SEARCH_SETTINGS_ORIGIN=origin, SESSION_SEARCH_SETTINGS_TOKEN='wrong'):
            self.assertIsNone(task_models.vault_access(VAULT, 'openai').key)


WORKER_PLANT = '''
import os, json
from rag_worker import task_sources
task_sources.BASES.update({name: os.environ['TEST_PROVIDER'] for name in task_sources.BASES})
'''

WORKER_SCRIPT = '''
import json, os, time
from pathlib import Path
from fastapi.testclient import TestClient
from rag_worker.api import app
base = Path(os.environ['TEST_BASE'])
vault, folder, record = 'a' * 32, base / 'one', base / 'record'
folder.mkdir(); record.mkdir()
for n in range(3):
    (folder / f'{n}.txt').write_text(f'item {n}')
where = lambda path, **extra: dict(path=str(path), device=str(os.stat(path).st_dev), inode=str(os.stat(path).st_ino), **extra)
place = dict(record=where(record), folders=[where(folder, id='1' * 32)])
host = {'host': '127.0.0.1:8765', 'authorization': 'Bearer synthetic', 'origin': 'http://127.0.0.1:8765', 'x-mediawell-browse-control': 'c' * 64}
with TestClient(app, base_url='http://127.0.0.1:8765') as client:
    def task(verb, **args):
        reply = client.post('/api/browse-control/task', json=dict(vaultId=vault, epoch=1, verb=verb, args=args, **place), headers=host)
        assert reply.status_code == 200, reply.text
        return reply.json()
    def settled(run):
        deadline = time.monotonic() + 60
        while task('status', runId=run)['state'] in ('starting', 'running') and time.monotonic() < deadline:
            time.sleep(.05)
        return task('status', runId=run)
    assert client.post('/api/browse-control/index-open', json=dict(vaultId=vault), headers=host).status_code == 200
    made = task('create', spec=dict(name='Read', instruction='Read', model=dict(source='openai', id='made-up-model'), output=dict(kind='description'), scope=dict(type='vault'), review=False))
    answer = task('askRun', taskId=made['id'])
    assert answer['preparing'], answer
    deadline = time.monotonic() + 60
    while (asked := task('askStatus', runId=answer['runId'])).get('preparing') and time.monotonic() < deadline:
        time.sleep(.05)
    assert asked['asks'] and asked['items'] == 3, asked
    run = task('grantSend', runId=asked['runId'], nonce=asked['nonce'])
    assert run['state'] == 'starting', run
    final = settled(run['runId'])
    assert final['state'] == 'finished' and final['sent'] == 3, final
    offers = client.post('/api/browse-control/model-offers', json={}, headers=host)
    assert offers.status_code == 200 and all(row['runs'] == 'this-mac' for row in offers.json()['models']), offers.text
    check = lambda body: client.post('/api/browse-control/model-key-check', json=body, headers=host)
    assert check(dict(provider='openai', key=os.environ['TEST_MARKER'])).json() == {'answer': 'accepted'}
    assert os.environ['TEST_MARKER'] not in check(dict(provider='openai', key=os.environ['TEST_MARKER'], extra=1)).text
    assert client.post('/api/browse-control/model-offers', json={}, headers=dict(host) | {'x-mediawell-browse-control': 'd' * 64}).status_code == 403
    print(json.dumps(final))
'''


STOP_SCRIPT = '''
import os, time
from pathlib import Path
import httpx
from fastapi.testclient import TestClient
from rag_worker.api import app
base = Path(os.environ['TEST_BASE'])
vault, folder, record = 'a' * 32, base / 'one', base / 'record'
folder.mkdir(); record.mkdir()
for n in range(40):
    (folder / f'{n:02}.txt').write_text(f'item {n}')
where = lambda path, **extra: dict(path=str(path), device=str(os.stat(path).st_dev), inode=str(os.stat(path).st_ino), **extra)
place = dict(record=where(record), folders=[where(folder, id='1' * 32)])
host = {'host': '127.0.0.1:8765', 'authorization': 'Bearer synthetic', 'origin': 'http://127.0.0.1:8765', 'x-mediawell-browse-control': 'c' * 64}
arrived = lambda: httpx.get(os.environ['TEST_PROVIDER'] + '/count', trust_env=False).json()['count']
with TestClient(app, base_url='http://127.0.0.1:8765') as client:
    def task(verb, epoch=1, **args):
        reply = client.post('/api/browse-control/task', json=dict(vaultId=vault, epoch=epoch, verb=verb, args=args, **place), headers=host)
        assert reply.status_code == 200, reply.text
        return reply.json()
    assert client.post('/api/browse-control/index-open', json=dict(vaultId=vault), headers=host).status_code == 200
    made = task('create', spec=dict(name='Read', instruction='Read', model=dict(source='openai', id='made-up-model'), output=dict(kind='description'), scope=dict(type='vault'), review=False))
    answer = task('askRun', taskId=made['id'])
    deadline = time.monotonic() + 60
    while (asked := task('askStatus', runId=answer['runId'])).get('preparing') and time.monotonic() < deadline:
        time.sleep(.05)
    run = task('grantSend', runId=asked['runId'], nonce=asked['nonce'])
    deadline = time.monotonic() + 60
    while arrived() < 2 and time.monotonic() < deadline:
        time.sleep(.01)
    assert arrived() >= 2
    # What setLocalOnly does after saving. Main here still says the vault may send, so what holds
    # is the stop itself: when this answers, the worker has gone.
    assert client.post('/api/browse-control/task-revoke', json=dict(vaultId=vault, epoch=2), headers=host).status_code == 200
    at_stop = arrived()
    time.sleep(1.5)
    assert arrived() == at_stop, 'something left after the stop'
    assert at_stop < 40
    state = task('status', epoch=2, runId=run['runId'])
    assert state['state'] == 'paused', state
    assert task('askRun', epoch=2, taskId=made['id'])['preparing'], 'carrying on asks again'
'''


RELEASE_SCRIPT = '''
import os, time
from pathlib import Path
from fastapi.testclient import TestClient
from rag_worker.api import app
from rag_worker.desktop_api import manager
base = Path(os.environ['TEST_BASE'])
vault, folder, record = 'a' * 32, base / 'one', base / 'record'
folder.mkdir(); record.mkdir()
for n in range(4000):
    (folder / f'{n:04}.txt').write_text(f'item {n}')
where = lambda path, **extra: dict(path=str(path), device=str(os.stat(path).st_dev), inode=str(os.stat(path).st_ino), **extra)
place = dict(record=where(record), folders=[where(folder, id='1' * 32)])
host = {'host': '127.0.0.1:8765', 'authorization': 'Bearer synthetic', 'origin': 'http://127.0.0.1:8765', 'x-mediawell-browse-control': 'c' * 64}
with TestClient(app, base_url='http://127.0.0.1:8765') as client:
    def task(verb, epoch=1, **args):
        reply = client.post('/api/browse-control/task', json=dict(vaultId=vault, epoch=epoch, verb=verb, args=args, **place), headers=host)
        assert reply.status_code == 200, reply.text
        return reply.json()
    def preparing():
        made = task('create', spec=dict(name='Read', instruction='Read', model=dict(source='openai', id='made-up-model'), output=dict(kind='description'), scope=dict(type='vault')))
        started = time.monotonic()
        answer = task('askRun', taskId=made['id'])
        assert answer['preparing'] and answer['view']['state'] == 'preparing', answer
        assert time.monotonic() - started < 3, 'the desktop waited on the preparation'
        deadline = time.monotonic() + 60
        while not (base / 'read.txt').exists() and time.monotonic() < deadline:
            time.sleep(.02)
        assert (base / 'read.txt').exists(), 'the worker read nothing'
        started = time.monotonic()
        assert task('askStatus', runId=answer['runId'])['preparing']
        assert time.monotonic() - started < 3, 'a verb waited behind the preparation'
        return answer['runId']
    assert client.post('/api/browse-control/index-open', json=dict(vaultId=vault), headers=host).status_code == 200
    run = preparing()
    started = time.monotonic()
    assert client.post('/api/browse-control/task-revoke', json=dict(vaultId=vault, epoch=2), headers=host).status_code == 200
    assert time.monotonic() - started < 15, 'a revoke waited behind the preparation'
    assert not manager.busy(), 'revoked with the preparation still running'
    seen = (base / 'read.txt').stat().st_size
    time.sleep(.5)
    assert (base / 'read.txt').stat().st_size == seen, 'the preparation went on reading'
    assert task('status', epoch=2, runId=run)['state'] == 'paused'
    (base / 'read.txt').unlink()
    run = task('askRun', epoch=2, taskId=task('list', epoch=2)[0]['id'])['runId']
    deadline = time.monotonic() + 60
    while not (base / 'read.txt').exists() and time.monotonic() < deadline:
        time.sleep(.02)
    started = time.monotonic()
    assert client.post('/api/browse-control/index-close', json=dict(vaultId=vault), headers=host).status_code == 200
    assert time.monotonic() - started < 15, 'a release waited behind the preparation'
    assert not manager.busy(), 'released with the preparation still running'
'''

RELEASE_PLANT = WORKER_PLANT + '''
import time
from rag_worker import task_execution as task_runner
real = task_runner.item_parts
def slowly(store, identity, **kwargs):
    with open(os.path.join(os.environ['TEST_BASE'], 'read.txt'), 'a') as stream:
        stream.write('x')
    time.sleep(.05)
    return real(store, identity, **kwargs)
task_runner.item_parts = slowly
'''


class ThroughTheWorker(unittest.TestCase):
    def test_a_release_during_a_large_preparation_returns_and_stops_it(self):
        """4,000 items at a pace that would take minutes, with the real routes and worker."""
        main, provider = FakeMain(), Recorder()
        self.addCleanup(main.close)
        self.addCleanup(provider.close)
        main.local_only[VAULT] = False
        main.keys['openai'] = MARKER
        self.through(RELEASE_SCRIPT, main, provider, RELEASE_PLANT)
        self.assertEqual(provider.connections, 0)

    def test_a_stop_means_nothing_more_leaves(self):
        """The real worker mid-run against a slow fake provider, stopped as Local only stops it."""
        main, provider = FakeMain(), Recorder()

        def slowly(handler):
            if handler.command == 'GET':
                outer = provider.requests
                return 200, {'count': len([row for row in outer if row['method'] == 'POST'])}
            time.sleep(.15)
            return Recorder.answer(handler)
        provider.reply = slowly
        self.addCleanup(main.close)
        self.addCleanup(provider.close)
        main.local_only[VAULT] = False
        main.keys['openai'] = MARKER
        self.through(STOP_SCRIPT, main, provider)

    def test_the_real_worker_process(self):
        """The real engine routes, JobManager and worker process, with the broker's credential in
        its environment and only fake servers to talk to."""
        main, provider = FakeMain(), Recorder()
        self.addCleanup(main.close)
        self.addCleanup(provider.close)
        main.local_only[VAULT] = False
        main.keys['openai'] = MARKER
        self.through(WORKER_SCRIPT, main, provider)
        self.assertEqual(len([row for row in provider.requests if row['method'] == 'POST']), 3)

    def through(self, script, main, provider, plant=WORKER_PLANT):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory).resolve()
            hooks, data = base / 'hooks', base / 'data'
            hooks.mkdir()
            data.mkdir()
            (hooks / 'sitecustomize.py').write_text(plant)
            env = os.environ | dict(
                SESSION_SEARCH_DESKTOP='1', SESSION_SEARCH_DATA=str(data), SESSION_SEARCH_VAULT_INDEXES=str(base / 'indexes'), HOME=str(base), TEST_BASE=str(base),
                TEST_PROVIDER=provider.url, TEST_MARKER=MARKER, PYTHONPATH=os.pathsep.join((str(hooks), str(ROOT))), SESSION_SEARCH_TOKEN='synthetic', SESSION_SEARCH_VERSION='task-test',
                SESSION_SEARCH_BROWSE_CONTROL='c' * 64, SESSION_SEARCH_SETTINGS_ORIGIN=main.url, SESSION_SEARCH_SETTINGS_TOKEN='made-up-token', SESSION_SEARCH_PORT='8765')
            result = subprocess.run([sys.executable, '-B', '-c', textwrap.dedent(script)], cwd=ROOT, env=env, text=True, capture_output=True, timeout=180)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertNotIn(MARKER, result.stdout + result.stderr)
            stray = [str(path) for path in base.rglob('*') if path.is_file() and path.suffix != '.py' and MARKER.encode() in path.read_bytes()]
            self.assertEqual(stray, [])


if __name__ == '__main__':
    unittest.main()
