"""Read text run mode: the same ordered trace for pictures, PDF pages and both.

A complete Read text run against the fake remote reader records, in order: run states, send states,
page-slot steps, the prepared send rows, what the person's yes was bound to, the proposals kept and the
reasons pages were left out. Identifiers that change from run to run are replaced by placeholders.
`trace()` is also used to compare the code before and after a change on one machine (MULTIWELL_TRACE_OUT).
"""
import json
import os
import sys
from unittest import skipUnless
from unittest.mock import patch

from PIL import Image

from rag_worker import task_execution, task_ledger, task_run_control
from rag_worker.recognition import reading_field
from rag_worker.vault_index import indexes
from tests import test_polyscriptor as fixture
from tests.test_task_runner import ONE, VAULT, spec

SCOPES = {
    'pictures': {'type': 'kind', 'kinds': ['image']},
    'pdf-pages': {'type': 'item', 'path': f'{ONE}/scan.pdf', 'pages': [1, 2]},
    'both': {'type': 'kind', 'kinds': ['image', 'pdf']},
}


class ReadTextRunMode(fixture.PolyscriptorFixture):
    def setUp(self):
        super().setUp()
        Image.new('RGB', (160, 100), 'white').save(self.one / 'second.png')
        pages = [Image.new('RGB', (160, 100), colour) for colour in ('white', 'ivory')]
        moment = 'D:20261127000000Z'    # the same bytes on every run, so traces compare
        pages[0].save(self.one / 'scan.pdf', save_all=True, append_images=pages[1:], creationDate=moment, modDate=moment)

    def trace(self, scope):
        connection = self.add()
        task = self.verb('create', spec=spec(name='Read', scope=scope, model=connection['models'][0]['ref'],
                                           output={'kind': 'read_text'}))
        events, bound = [], []
        ref = connection['models'][0]['ref']['id']
        names = {task['id']: 'TASK', ref: 'MODEL', self.origin: 'ORIGIN'}

        def named(value):
            text = json.dumps(value, sort_keys=True)
            for real, placeholder in names.items():
                text = text.replace(real, placeholder)
            return json.loads(text)

        set_state, set_send_state, advance = task_ledger.set_state, task_ledger.set_send_state, task_ledger.advance_page_send
        prepared_send = task_ledger.prepared_send
        binding = task_execution._binding

        def record_state(run_id, state, reason=None, **options):
            names.setdefault(run_id, f'RUN{len(names)}')
            events.append(['run', state])
            return set_state(run_id, state, reason, **options)

        def record_prepared(run_id, rows, left_out):
            done = prepared_send(run_id, rows, left_out)
            if done:    # the question is written and the run put in `asking` in one transaction
                events.append(['run', 'asking'])
            return done

        def record_send(run_id, was, now):
            changed = set_send_state(run_id, was, now)
            if changed:
                events.append(['send', was, now])
            return changed

        def record_slot(row, ref, raw_scope, step, **ids):
            changed = advance(row, ref, raw_scope, step, **ids)
            if changed:
                events.append(['slot', step, row['seq'], row['candidate']])
            return changed

        def record_binding(run, rows):
            bound.append([{key: value for key, value in row.items() if key != 'run_id'} for row in rows])
            return binding(run, rows)

        with patch.object(task_ledger, 'set_state', side_effect=record_state), \
                patch.object(task_ledger, 'set_send_state', side_effect=record_send), \
                patch.object(task_ledger, 'prepared_send', side_effect=record_prepared), \
                patch.object(task_ledger, 'advance_page_send', side_effect=record_slot), \
                patch.object(task_execution, '_binding', side_effect=record_binding), \
                patch.object(task_run_control, '_binding', side_effect=record_binding), \
                patch.object(fixture.ps, 'POLL_SECONDS', 0):
            answer = self.verb('askRun', taskId=task['id'])
            names[fixture.ps._destination(*fixture.ps._selected(fixture.ModelRef(**connection['models'][0]['ref']))).revision] = 'DESTINATION'
            run = answer['runId']
            names[run] = 'RUN'
            fixture.task_runner.run_job(self.manager.started[-1], lambda: False, lambda **_: None)
            question = self.verb('askStatus', runId=run)
            with indexes.using(VAULT):
                rows = [{key: (json.loads(value) if key == 'page_scope' and value else value)
                         for key, value in row.items() if key != 'run_id'} for row in task_ledger.send_rows(run)]
            self.confirm(question)
            status = self.work(run)
        store = self.store()
        proposals = []
        for path in sorted({row['path'] for row in rows}):
            record = store.load(path)
            for proposal in record.pending_proposals() if record else ():
                proposals.append({'path': path, 'field': proposal['field'],
                                  'run': proposal.get('recognition_run'), 'expected_active': proposal.get('expected_active'),
                                  'request': proposal.get('recognition_request'), 'variant': proposal.get('variant')})
        for request in {proposal['request'] for proposal in proposals}:
            names[request] = 'REQUEST'    # derived from the connection's model id, which differs per run
        return named({'events': events, 'rows': rows, 'bound': bound, 'left': question['leftOut'],
                      'items': question['items'], 'proposals': proposals,
                      'finished': {key: status[key] for key in ('state', 'done', 'failed', 'skipped', 'sent')}})

    def check(self, name):
        trace = self.trace(SCOPES[name])
        out = os.environ.get('MULTIWELL_TRACE_OUT')
        if out:
            with open(f'{out}-{name}.json', 'w') as stream:
                json.dump(trace, stream, indent=1, sort_keys=True)
        pages = [(row['path'].rsplit('/', 1)[-1], row['page_scope']['page']) for row in trace['rows']]
        self.assertEqual(pages, EXPECTED_PAGES[name])
        # Pictures leave under the same page authority as PDF pages: a page scope, never a content digest.
        for row in trace['rows']:
            self.assertTrue(row['page_scope'])
            self.assertIsNone(row['content_digest'])
        self.assertEqual(trace['events'], EXPECTED_EVENTS[name])
        self.assertEqual(trace['left'], [])
        self.assertEqual([(proposal['path'].rsplit('/', 1)[-1], proposal['field'], proposal['run']) for proposal in trace['proposals']],
                         [(file, reading_field(page), 'RUN') for file, page in sorted(EXPECTED_PAGES[name])])
        self.assertEqual(trace['finished'], {'state': 'finished', 'done': len(pages), 'failed': 0, 'skipped': 0, 'sent': len(pages)})

    def test_pictures(self):
        self.check('pictures')

    @skipUnless(sys.platform == 'darwin', 'PDF pages are prepared with macOS PDFKit')
    def test_pdf_pages(self):
        self.check('pdf-pages')

    @skipUnless(sys.platform == 'darwin', 'PDF pages are prepared with macOS PDFKit')
    def test_pictures_and_pdf_pages(self):
        self.check('both')


# Captured from origin/main 76aa557 before the run mode was made explicit.
EXPECTED_PAGES = {
    'pictures': [('private-original.jpg', None), ('second.png', None)],
    'pdf-pages': [('scan.pdf', 1), ('scan.pdf', 2)],
    'both': [('private-original.jpg', None), ('scan.pdf', 1), ('scan.pdf', 2), ('second.png', None)],
}
_ADMITTED = [['run', 'preparing'], ['run', 'asking'], ['run', 'starting'], ['send', 'granted', 'live'], ['run', 'paused'], ['run', 'running']]
EXPECTED_EVENTS = {
    name: [*_ADMITTED, *[['slot', step, seq, 0] for seq in range(len(pages)) for step in ('upload', 'submit', 'bind')], ['run', 'finished']]
    for name, pages in EXPECTED_PAGES.items()
}
