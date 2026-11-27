"""Saved Polyscriptor connections from before the location flag was retired.

Old Settings files carry `local` on every connection. They are read as they are, their model
references and page destinations keep their identity, and every one of them needs permission to
send a page, loopback included. New connections are written without the flag, and the window can no
longer send it. Fixtures are made up; no server is contacted unless a test starts the fake one.
"""
import json

from rag_worker import polyscriptor as ps
from rag_worker.task_models import LEAVES, ModelRef
from tests.test_polyscriptor import BASE, OFFER, PolyscriptorFixture
from tests.test_task_runner import VAULT

ID = 'ps-' + 'a' * 32
# Computed by the code before the flag was retired (origin/main 76aa557) for rows ps-111…, ps-222…, ps-333…:
# reference id and destination revision.
GOLDEN = {
    (True, 'http://127.0.0.1:8766'): ('71056ab1bd626000a8c66d8bc67db222', '9a2c40f8c1577928366c418059d671d875f08369b405dc5b22dc3f53a075b918'),
    (False, 'http://127.0.0.1:8766'): ('45658a620a2aa8abd61a53336d2a3e3e', '97b7659a8ec7dd995e561e7277780814a0d58622ab01e05c49cf9bee4093e36f'),
    (False, 'https://reading.example'): ('b669d2b65f39969047fe9942584f3db5', 'e106a9f77f2971f5e7c0f5cb758cc39ee850136586eb77c9cd38b03423615d51'),
}


def inventory():
    return ps._inventory({'protocol': ps.PROTOCOL, 'revision': ps.UPSTREAM_REVISION, 'models': [OFFER]})[0]


def old_row(id, origin, local):
    """A connection as Settings wrote it while the flag existed."""
    return {'id': id, 'label': 'Reading desk', 'origin': origin, 'local': local, 'has_key': False, 'models': [inventory()]}


class LegacyConnections(PolyscriptorFixture):
    def write(self, rows):
        ps.private_json(ps._catalogue(), {'connections': rows, 'history': []})
        return ps._catalogue().read_bytes()

    def test_old_rows_keep_their_references_and_destinations(self):
        rows = {}
        for number, (local, origin) in enumerate(GOLDEN):
            id = 'ps-' + str(number + 1) * 32
            rows[id] = old_row(id, origin, local)
        stored = self.write(rows)
        listed = {row['id']: row for row in self.http.get(BASE).json()['connections']}
        self.assertEqual(set(listed), set(rows))
        for id, row in rows.items():
            reference, revision = GOLDEN[row['local'], row['origin']]
            snapshot = listed[id]
            self.assertNotIn('local', snapshot, 'the window no longer sees the flag')
            ref = ModelRef(**snapshot['models'][0]['ref'])
            self.assertEqual(ref, ModelRef(ps.SOURCE, f'{id}/{reference}'))
            self.assertEqual(ps._destination(*ps._selected(ref)).revision, revision)
            info = ps.source.info(ref)
            self.assertEqual(info.runs, LEAVES, 'every server needs permission to send a page')
            self.assertIsNotNone(info.read_text_destination)
        self.assertEqual(ps._catalogue().read_bytes(), stored, 'reading an old file does not rewrite it')
        self.assertEqual(self.server.requests, [])

    def test_an_old_loopback_row_is_refused_in_local_only_and_asks_before_sending(self):
        row = old_row(ID, self.origin, True)
        self.write({ID: row})
        saved, = self.http.get(BASE).json()['connections']
        ref = ModelRef(**saved['models'][0]['ref'])
        task = self.task(saved)
        self.main.local_only[VAULT] = True
        self.assertNotIn(ref, ps.source.listing(VAULT))
        self.assertEqual(self.verb('askSample', taskId=task['id']), {'asks': False})
        self.assertEqual(self.verb('status', runId=self.start(task))['state'], 'refused')
        self.main.local_only[VAULT] = False
        run, question = self.prepare(taskId=task['id'])
        self.assertEqual(question['sends'][0]['destination'], self.origin)
        self.verb('cancelSend', runId=run)
        self.assertEqual(self.server.uploads, [])
        # Refresh keeps the stored row as it was, apart from the models the server lists now.
        self.assertEqual(self.settings('refresh', {'id': ID}), saved)
        self.assertEqual(ps.connections()[ID], row)

    def test_new_rows_are_written_without_the_flag_and_match_the_old_remote_form(self):
        saved = self.settings('save', {'label': 'Reading desk', 'origin': self.origin, 'id': ID})
        stored = ps.connections()[ID]
        self.assertNotIn('local', stored)
        self.assertNotIn('local', saved)
        model = stored['models'][0]
        self.assertEqual(saved['models'][0]['ref']['id'], ps._model_ref(stored | {'local': False}, model).id)
        self.assertEqual(ps._destination(stored, model), ps._destination(stored | {'local': False}, model))
        self.assertEqual(self.settings('refresh', {'id': ID}), saved)
        self.assertNotIn('local', ps.connections()[ID])

    def test_the_window_can_no_longer_send_the_flag(self):
        draft = {'label': 'Reading desk', 'origin': self.origin}
        for local in (True, False, None):
            self.settings('check', draft | {'local': local}, 422)
            self.settings('save', draft | {'local': local, 'id': ID}, 422)
        self.assertEqual(self.server.requests, [])
        self.assertEqual(self.http.get(BASE).json()['connections'], [])

    def test_an_unreadable_flag_in_an_old_file_still_withholds_every_connection(self):
        row = old_row(ID, 'http://127.0.0.1:8766', 'yes')
        self.write({ID: row})
        self.assertEqual(self.http.get(BASE).json(), {'connections': [], 'issue': ps.SETTINGS_UNREADABLE})
        self.assertEqual(json.loads(ps._catalogue().read_text())['connections'][ID], row)
