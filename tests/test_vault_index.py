"""One index per vault, opened together; and the verified catalogue copy under the migration.

Made-up catalogues in temporary folders only. No model runs: `encode` is replaced.
"""
from tests import test_grounded_research
from contextlib import closing, contextmanager
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import struct
import subprocess
import sys
import tempfile
import textwrap
import threading
import unittest
from unittest import mock

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from rag_worker import catalogue_copy, embeddings, storage, vault_record  # noqa: E402
from rag_worker.desktop_config import DesktopError  # noqa: E402
from rag_worker.desktop_relocation import Refused, relocate  # noqa: E402
from rag_worker.source_bindings import binding_for, open_bound  # noqa: E402
from rag_worker.source_handles import revision_of  # noqa: E402
from rag_worker.vault_index import VaultIndexes, VaultNotOpen  # noqa: E402

ROOT = Path(__file__).parents[1]
ONE, TWO, THREE = '1' * 32, '2' * 32, '3' * 32
AXES = {'alpha': 0, 'beta': 1, 'gamma': 2}


def vector(axis):
    values = [0.0] * 768
    values[axis] = 1.0
    return struct.pack('768f', *values)


def fake_encode(inputs, query=False, batch_size=8):
    return np.stack([np.frombuffer(vector(AXES[text]), dtype=np.float32) for text in inputs])


def add(recording, text, frame=None):
    """One indexed recording with one passage, in the index in force."""
    with storage.database() as db:
        db.execute("""INSERT INTO recordings(id,title,path,sha256,duration,has_video,status,source_name,has_audio,media_kind,index_version,visual_complete)
                      VALUES(?,?,?,?,10,0,'indexed','x.wav',1,'audio',3,1)""", (recording, recording, f'/made-up/{recording}.wav', 'a' * 64))
        db.execute('INSERT INTO passages(id,recording_id,start,end,text,frame,text_vector) VALUES(?,?,0,1,?,?,?)',
                   (f'{recording}-p', recording, text, frame, vector(AXES[text])))


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='vault-index-')).resolve()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home = self.tmp / 'data'
        patcher = mock.patch.object(storage, 'DATA', self.home)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.base = self.tmp / 'indexes'
        self.indexes = VaultIndexes(self.base)


class OpenTogether(Base):
    def test_no_vault_keeps_the_engines_own_catalogue(self):
        storage.initialise()
        self.assertEqual(storage.index_root(), self.home)
        self.assertIsNone(storage.current_vault())
        add('home', 'alpha')
        self.assertTrue((self.home / 'session-search.sqlite3').is_file())
        self.assertFalse(self.base.exists())
        with mock.patch.object(embeddings, 'encode', fake_encode):
            found = embeddings.search_result('alpha')
        self.assertEqual([hit['recording_id'] for hit in found['hits']], ['home'])
        self.assertNotIn('vault_id', found['hits'][0])
        self.assertNotIn('?', found['hits'][0]['media_url'])

    def test_two_vaults_each_hold_their_own_index(self):
        self.indexes.open(ONE)
        self.indexes.open(TWO)
        self.assertEqual(self.indexes.opened(), [ONE, TWO])
        with self.indexes.using(ONE):
            add('in-one', 'alpha')
        with self.indexes.using(TWO):
            add('in-two', 'alpha')
        self.assertNotEqual(self.base / ONE, self.base / TWO)
        for vault, expected in ((ONE, 'in-one'), (TWO, 'in-two')):
            with self.indexes.using(vault), storage.database() as db:
                self.assertEqual([row['id'] for row in db.execute('SELECT id FROM recordings')], [expected])
        self.assertFalse((self.home / 'session-search.sqlite3').exists())

    def test_a_query_names_one_vault_or_both_and_every_result_says_which(self):
        self.indexes.open(ONE)
        self.indexes.open(TWO)
        with self.indexes.using(ONE):
            add('same-content', 'alpha')
        with self.indexes.using(TWO):
            add('same-content', 'alpha')
            add('other', 'beta')
        with mock.patch.object(embeddings, 'encode', fake_encode):
            one = self.indexes.search('alpha', [ONE], mode='text')
            both = self.indexes.search('alpha', [ONE, TWO], mode='text', limit=3)
        self.assertEqual({hit['vault_id'] for hit in one['hits']}, {ONE})
        self.assertEqual([(hit['vault_id'], hit['recording_id']) for hit in both['hits']],
                         [(ONE, 'same-content'), (TWO, 'same-content'), (TWO, 'other')])
        self.assertEqual(both['hits'][1]['media_url'], f'/api/media/same-content?vault={TWO}')
        self.assertEqual([entry['vault_id'] for entry in both['vaults']], [ONE, TWO])
        self.assertTrue(all(entry['searched'] for entry in both['vaults']))

    def test_a_vault_that_cannot_be_searched_is_reported_and_the_other_answers(self):
        self.indexes.open(ONE)
        self.indexes.open(TWO)
        with self.indexes.using(TWO):
            add('fine', 'alpha')
        from rag_worker.embeddings import search_result as real

        def refusing(query, *args, **kwargs):
            if storage.current_vault() == ONE:
                raise DesktopError('This vault needs reindexing.')
            return real(query, *args, **kwargs)
        with mock.patch.object(embeddings, 'encode', fake_encode), mock.patch.object(embeddings, 'search_result', refusing):
            found = self.indexes.search('alpha', [ONE, TWO], mode='text')
        self.assertEqual(found['vaults'][0], {'vault_id': ONE, 'searched': False, 'message': 'This vault needs reindexing.'})
        self.assertEqual([hit['vault_id'] for hit in found['hits']], [TWO])

    def test_a_closed_or_invented_vault_is_refused(self):
        self.indexes.open(ONE)
        with self.assertRaises(VaultNotOpen):
            self.indexes.search('alpha', [ONE, TWO])
        with self.assertRaises(VaultNotOpen):
            self.indexes.open('../escape')
        self.indexes.close(ONE)
        with self.assertRaises(VaultNotOpen):
            with self.indexes.using(ONE):
                pass

    def test_an_index_folder_that_is_a_link_is_refused(self):
        elsewhere = self.tmp / 'elsewhere'
        elsewhere.mkdir()
        self.base.mkdir()
        (self.base / ONE).symlink_to(elsewhere)
        with self.assertRaises(VaultNotOpen):
            self.indexes.open(ONE)
        self.assertEqual(list(elsewhere.iterdir()), [])

    def test_concurrent_requests_do_not_cross_indexes(self):
        self.indexes.open(ONE)
        self.indexes.open(TWO)
        with self.indexes.using(ONE):
            add('r1', 'alpha')
        with self.indexes.using(TWO):
            add('r2', 'alpha')
        wrong, ready = [], threading.Barrier(2)

        def reader(vault, expected):
            ready.wait()
            for _ in range(50):
                with self.indexes.using(vault), storage.database() as db:
                    if db.execute('SELECT id FROM recordings').fetchone()['id'] != expected:
                        wrong.append(vault)
        threads = [threading.Thread(target=reader, args=args) for args in ((ONE, 'r1'), (TWO, 'r2'))]
        [thread.start() for thread in threads]
        [thread.join() for thread in threads]
        self.assertEqual(wrong, [])


class RecordItems(Base):
    def setUp(self):
        super().setUp()
        self.originals = self.tmp / 'originals'
        self.originals.mkdir()
        (self.originals / 'a.mp3').write_bytes(b'made-up audio')
        self.records = self.tmp / 'records'
        store = vault_record.RecordStore.in_folder(self.records, self.originals)
        record = store.create(store.identify('a.mp3'))
        record.set_tags(['interview'])
        store.save(record)
        store.close()

    def tree(self, folder):
        return sorted((str(p.relative_to(folder)), p.read_bytes()) for p in folder.rglob('*') if p.is_file())

    def test_record_items_come_back_from_the_record_and_others_are_left_alone(self):
        self.indexes.open(ONE)
        self.indexes.open(TWO)
        with self.indexes.using(TWO):
            add('other', 'alpha')
        records, originals = self.tree(self.records), self.tree(self.originals)
        self.assertEqual(self.indexes.refresh_record_items(ONE, self.records, self.originals), {'items': 1, 'problems': 0})
        first = self.indexes.record_items(ONE)
        self.assertEqual(json.loads(first[0]['tags']), ['interview'])
        self.indexes.close(ONE)
        shutil.rmtree(self.base / ONE)
        self.indexes.open(ONE)
        self.assertEqual(self.indexes.record_items(ONE), [])
        self.indexes.refresh_record_items(ONE, self.records, self.originals)
        self.assertEqual(self.indexes.record_items(ONE), first)
        with self.indexes.using(TWO), storage.database() as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM recordings').fetchone()[0], 1)
        self.assertEqual((self.tree(self.records), self.tree(self.originals)), (records, originals), 'The index writes in neither.')

    def test_a_refresh_does_not_pretend_to_restore_searchable_content(self):
        self.indexes.open(ONE)
        with self.indexes.using(ONE):
            add('held-only-here', 'alpha')
        self.assertFalse(hasattr(self.indexes, 'rebuild'), 'The name must say what it does.')
        self.indexes.refresh_record_items(ONE, self.records, self.originals)
        with self.indexes.using(ONE), storage.database() as db:
            self.assertEqual([row['id'] for row in db.execute('SELECT id FROM recordings')], ['held-only-here'])

    def test_the_record_wins_over_the_index(self):
        self.indexes.open(ONE)
        self.indexes.refresh_record_items(ONE, self.records, self.originals)
        with self.indexes.using(ONE), storage.database() as db:
            db.execute("UPDATE record_items SET tags='[\"wrong\"]'")
        self.indexes.refresh_record_items(ONE, self.records, self.originals)
        self.assertEqual(json.loads(self.indexes.record_items(ONE)[0]['tags']), ['interview'])


class Api(Base):
    def test_search_and_reads_name_their_vault_and_nothing_else_changes(self):
        from fastapi.testclient import TestClient
        from rag_worker import api, vault_index
        with mock.patch.object(vault_index, 'indexes', self.indexes), mock.patch.object(api, 'indexes', self.indexes), \
                mock.patch.object(embeddings, 'encode', fake_encode):
            self.indexes.open(ONE)
            self.indexes.open(TWO)
            frame = self.tmp / 'frame-two.jpg'
            frame.write_bytes(b'made-up frame')
            with self.indexes.using(ONE):
                add('shared', 'alpha')
            with self.indexes.using(TWO):
                add('shared', 'alpha', str(frame))
            storage.initialise()
            add('home', 'gamma')
            app = api.app
            app.middleware_stack = None
            client = TestClient(app)
            both = client.post('/api/search', json={'query': 'alpha', 'mode': 'text', 'vaults': [ONE, TWO]}).json()
            self.assertEqual({hit['vault_id'] for hit in both['hits']}, {ONE, TWO})
            home = client.post('/api/search', json={'query': 'gamma', 'mode': 'text'}).json()
            self.assertEqual([hit['recording_id'] for hit in home['hits']], ['home'])
            self.assertNotIn('vaults', home)
            self.assertEqual(client.post('/api/search', json={'query': 'alpha', 'vaults': [THREE]}).status_code, 409)
            self.assertEqual(client.post('/api/ask', json={'query': 'alpha', 'vaults': [ONE]}).status_code, 422)
            self.assertEqual(client.get('/api/recordings/shared/passages').json(), [])
            in_two = client.get(f'/api/recordings/shared/passages?vault={TWO}').json()
            self.assertEqual(len(in_two), 1)
            self.assertEqual(in_two[0]['frame_url'], f'/api/frames/shared-p?vault={TWO}')
            self.assertEqual(client.get(in_two[0]['frame_url']).content, b'made-up frame')
            self.assertEqual(client.get(f'/api/frames/shared-p?vault={ONE}').status_code, 404, 'One has no frame for this passage.')
            self.assertEqual(client.get(f'/api/media/shared?vault={THREE}').status_code, 404)
            self.assertEqual(client.get('/api/frames/shared-p').status_code, 404, 'The engine catalogue holds no such passage.')
            app.middleware_stack = None

    def test_a_scoped_response_keeps_its_vault_and_a_vault_nothing_honours_is_refused(self):
        from fastapi.testclient import TestClient
        from rag_worker import api, vault_index
        with mock.patch.object(vault_index, 'indexes', self.indexes), mock.patch.object(api, 'indexes', self.indexes):
            self.indexes.open(ONE)
            self.indexes.open(TWO)
            picture = self.tmp / 'picture.png'
            picture.write_bytes(b'made-up image')
            with self.indexes.using(ONE):
                add('both', 'alpha')
            with self.indexes.using(TWO), storage.database() as db:
                db.execute("""INSERT INTO recordings(id,title,path,sha256,duration,has_video,status,source_name,has_audio,media_kind,width,height,index_version,visual_complete)
                              VALUES('both','both',?,?,NULL,0,'indexed','x.png',0,'image',1,1,3,1)""", (str(picture), 'b' * 64))
            storage.initialise()
            add('home', 'gamma')
            app = api.app
            app.middleware_stack = None
            client = TestClient(app)
            source = client.get(f'/api/recordings/both/source?vault={TWO}').json()
            self.assertEqual((source['media_url'], source['image_url'], source['frame_url']),
                             (f'/api/media/both?vault={TWO}', f'/api/images/both?vault={TWO}', f'/api/images/both?vault={TWO}'))
            self.assertEqual(client.get(f'/api/recordings/both/source?vault={ONE}').json()['media_url'], f'/api/media/both?vault={ONE}')
            self.assertNotIn('?', client.get('/api/recordings/home/source').json()['media_url'])
            self.assertEqual(client.get(f'/api/recordings?vault={TWO}').status_code, 400)
            self.assertEqual(client.get(f'/api/status?vault={TWO}').status_code, 400)
            self.assertEqual(client.post(f'/api/search?vault={TWO}', json={'query': 'alpha'}).status_code, 400)
            self.assertEqual(client.get(f'/api/recordings/both/source?vault={ONE}&vault={TWO}').status_code, 400)
            self.assertEqual(client.get('/api/recordings?vault=').status_code, 400)
            self.assertEqual(client.get('/api/recordings/both/source?vault=').status_code, 404, 'Blank is not the same as no vault.')
            self.assertEqual([row['id'] for row in client.get('/api/recordings').json()], ['home'])
            app.middleware_stack = None

    def test_the_engine_opens_and_closes_an_index_only_through_main(self):
        with tempfile.TemporaryDirectory(prefix='vault-control-') as directory:
            env = os.environ | dict(SESSION_SEARCH_DESKTOP='1', SESSION_SEARCH_DATA=str(Path(directory) / 'data'),
                                    SESSION_SEARCH_VAULT_INDEXES=str(Path(directory) / 'indexes'),
                                    SESSION_SEARCH_PORT='19877', SESSION_SEARCH_TOKEN='made-up-launch-token',
                                    SESSION_SEARCH_VERSION='test', HF_HOME=str(Path(directory) / 'models'),
                                    SESSION_SEARCH_BROWSE_CONTROL='c' * 64, PYTHONPATH=str(ROOT))
            script = textwrap.dedent(f"""
                from pathlib import Path
                from fastapi.testclient import TestClient
                from rag_worker.api import app
                from rag_worker import vault_index
                host = {{'host': '127.0.0.1:19877', 'authorization': 'Bearer made-up-launch-token', 'origin': 'http://127.0.0.1:19877'}}
                with TestClient(app, base_url='http://127.0.0.1:19877') as client:
                    body = {{'vaultId': {ONE!r}}}
                    assert client.post('/api/browse-control/index-open', json=body, headers=host).status_code == 403
                    assert vault_index.indexes.opened() == []
                    allowed = host | {{'x-mediawell-browse-control': 'c' * 64}}
                    assert client.post('/api/browse-control/index-open', json=body, headers=allowed).status_code == 200
                    assert vault_index.indexes.opened() == [{ONE!r}]
                    assert Path({directory!r}, 'indexes', {ONE!r}, 'session-search.sqlite3').is_file()
                    assert client.post('/api/browse-control/index-open', json={{'path': '/tmp'}}, headers=allowed).status_code == 422
                    assert client.post('/api/browse-control/index-close', json=body, headers=allowed).status_code == 200
                    assert vault_index.indexes.opened() == []
                """)
            subprocess.run([sys.executable, '-c', script], env=env, check=True, timeout=120)


class CatalogueCopy(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='catalogue copy ')).resolve()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.old = self.tmp / 'old'
        self.old.mkdir()
        self.new = self.tmp / 'new'
        self.new.mkdir()
        self.source = str(self.old / 'session-search.sqlite3')
        self.target = str(self.new / 'session-search.sqlite3')
        (self.old / 'frames').mkdir()
        (self.new / 'frames').mkdir()
        (self.old / 'frames/a.jpg').write_bytes(b'x')
        (self.new / 'frames/a.jpg').write_bytes(b'x')
        db = sqlite3.connect(self.source, isolation_level=None)
        db.execute('PRAGMA journal_mode=WAL')
        db.executescript('''
            CREATE TABLE recordings (id TEXT PRIMARY KEY, path TEXT NOT NULL, sha256 TEXT);
            CREATE TABLE passages (id TEXT PRIMARY KEY, recording_id TEXT, start REAL, "end" REAL, text TEXT, frame TEXT, text_vector BLOB, frame_vector BLOB);
            CREATE TABLE research_operations (id TEXT PRIMARY KEY, state TEXT, updated REAL, result TEXT, snapshot TEXT);
            CREATE TABLE future_table (key TEXT PRIMARY KEY, value BLOB) WITHOUT ROWID;
        ''')
        db.execute('INSERT INTO recordings VALUES(?,?,?)', ('r', str(self.old / 'frames/a.jpg'), 'a'))
        db.execute('INSERT INTO passages VALUES(?,?,?,?,?,?,?,?)', ('p', 'r', 0, 1, 'text', str(self.old / 'frames/a.jpg'), b'v', None))
        snapshot = {'chunks': [{'frame': str(self.old / 'frames/a.jpg'), 'frame_stat': [1]}], 'sources': [], 'source_ids': ['r'], 'scope_ids': ['r']}
        db.execute("INSERT INTO research_operations VALUES('o','complete',1,'{}',?)", (json.dumps(snapshot),))
        db.execute("INSERT INTO future_table VALUES('k',x'00')")
        db.close()

    def hot_wal(self, path):
        """One more committed row that only the write-ahead log holds, as after a crash."""
        code = textwrap.dedent(f"""
            import os, sqlite3
            db = sqlite3.connect({path!r}, isolation_level=None)
            db.execute('PRAGMA wal_autocheckpoint=0')
            db.execute("INSERT INTO recordings VALUES('only-in-wal','/made-up/external.wav','b')")
            os._exit(0)
            """)
        subprocess.run([sys.executable, '-I', '-B', '-c', code], check=True, timeout=60)
        self.assertGreater(os.path.getsize(path + '-wal'), 0)

    def compare(self):
        return catalogue_copy.compare(self.source, self.target, [str(self.old)], str(self.new), str(self.new))

    def staged(self):
        catalogue_copy.backup(self.source, self.target)
        relocate(self.target, [str(self.old)], str(self.new))

    def test_backup_takes_the_write_ahead_log_and_leaves_the_old_bytes_alone(self):
        self.hot_wal(self.source)
        before = [Path(self.source + suffix).read_bytes() for suffix in ('', '-wal')]
        catalogue_copy.backup(self.source, self.target)
        db = sqlite3.connect(self.target)
        self.assertEqual(db.execute("SELECT COUNT(*) FROM recordings WHERE id='only-in-wal'").fetchone()[0], 1)
        db.close()
        self.assertEqual([Path(self.source + suffix).read_bytes() for suffix in ('', '-wal')], before)
        self.assertEqual(os.stat(self.target).st_mode & 0o777, 0o600)
        self.assertEqual(sorted(p.name for p in self.new.iterdir()), ['frames', 'session-search.sqlite3'])

    def test_failed_repeat_backup_preserves_an_existing_catalogue_until_retry(self):
        from errno import ENOSPC
        from unittest.mock import patch

        catalogue_copy.backup(self.source, self.target)
        prior = Path(self.target).read_bytes()
        original = sqlite3.connect(self.source, isolation_level=None)
        try:
            original.execute("UPDATE future_table SET value=x'70'")
        finally:
            original.close()
        before = Path(self.source).read_bytes()

        with patch.object(catalogue_copy, '_sync', side_effect=OSError(ENOSPC, 'fixture refuses to sync the new catalogue')):
            with self.assertRaisesRegex(OSError, 'fixture refuses'):
                catalogue_copy.backup(self.source, self.target)
        self.assertTrue(Path(self.target).is_file(), 'A published previous backup is still available.')
        self.assertEqual(Path(self.target).read_bytes(), prior)
        self.assertEqual(Path(self.source).read_bytes(), before)

        catalogue_copy.backup(self.source, self.target)
        db = sqlite3.connect(self.target)
        try:
            self.assertEqual(db.execute('SELECT value FROM future_table').fetchone()[0], b'p')
        finally:
            db.close()
        self.assertEqual(sorted(p.name for p in self.new.iterdir()), ['frames', 'session-search.sqlite3'])

    def test_repeat_backup_leaves_a_previous_write_ahead_log_with_its_catalogue(self):
        catalogue_copy.backup(self.source, self.target)
        previous = sqlite3.connect(self.target, isolation_level=None)
        wal = Path(self.target + '-wal')
        try:
            previous.execute('PRAGMA journal_mode=WAL')
            previous.execute('PRAGMA wal_autocheckpoint=0')
            previous.execute("UPDATE future_table SET value=x'80'")
            before = [Path(self.target).read_bytes(), wal.read_bytes()]
            self.assertGreater(len(before[1]), 0)

            with self.assertRaisesRegex(Refused, 'database-busy'):
                catalogue_copy.backup(self.source, self.target)
            self.assertEqual([Path(self.target).read_bytes(), wal.read_bytes()], before)
            self.assertEqual(previous.execute('SELECT value FROM future_table').fetchone()[0], b'\x80')
        finally:
            previous.close()

        catalogue_copy.backup(self.source, self.target)
        db = sqlite3.connect(self.target)
        try:
            self.assertEqual(db.execute('SELECT value FROM future_table').fetchone()[0], b'\0')
        finally:
            db.close()
        self.assertEqual(sorted(p.name for p in self.new.iterdir()), ['frames', 'session-search.sqlite3'])

    def test_repeat_backup_recovers_a_crashed_staged_catalogue_writer(self):
        catalogue_copy.backup(self.source, self.target)
        self.hot_wal(self.target)
        with closing(sqlite3.connect(self.source, isolation_level=None)) as source:
            source.execute("UPDATE future_table SET value=x'70'")

        try:
            catalogue_copy.backup(self.source, self.target)
        except Refused as error:
            self.fail(f'A crashed writer must not defer replacement indefinitely: {error}')

        with closing(sqlite3.connect(self.target)) as staged:
            self.assertEqual(staged.execute('SELECT value FROM future_table').fetchone()[0], b'p')
        self.assertEqual(sorted(p.name for p in self.new.iterdir()), ['frames', 'session-search.sqlite3'])

    def test_failed_publication_keeps_the_checkpointed_staged_rows(self):
        catalogue_copy.backup(self.source, self.target)
        self.hot_wal(self.target)

        with mock.patch.object(catalogue_copy.os, 'rename', side_effect=OSError('fixture refuses publication')):
            with self.assertRaisesRegex(OSError, 'fixture refuses publication'):
                catalogue_copy.backup(self.source, self.target)

        self.assertFalse(Path(self.target + '-wal').exists())
        with closing(sqlite3.connect(self.target)) as staged:
            self.assertEqual(staged.execute("SELECT sha256 FROM recordings WHERE id='only-in-wal'").fetchone(), ('b',))
        catalogue_copy.backup(self.source, self.target)
        with closing(sqlite3.connect(self.target)) as staged:
            self.assertIsNone(staged.execute("SELECT sha256 FROM recordings WHERE id='only-in-wal'").fetchone())

    def test_repeat_backup_refuses_when_sqlite_cannot_checkpoint_on_close(self):
        catalogue_copy.backup(self.source, self.target)
        self.hot_wal(self.target)
        pair = [Path(self.target + suffix) for suffix in ('', '-wal')]
        before = [path.read_bytes() for path in pair]
        connect = sqlite3.connect

        def connect_without_checkpoint(path, **options):
            # A genuine read-only SQLite handle can check the catalogue but cannot checkpoint it.
            return connect(path.replace('?mode=rw', '?mode=ro'), **options)

        with mock.patch.object(catalogue_copy.sqlite3, 'connect', side_effect=connect_without_checkpoint) as opened:
            with self.assertRaisesRegex(Refused, 'database-busy'):
                catalogue_copy.backup(self.source, self.target)
        self.assertTrue(any(path.endswith('?mode=rw') for (path,), _ in opened.call_args_list))
        self.assertEqual([path.read_bytes() for path in pair], before)
        self.assertFalse(Path(self.target + '.partial').exists())
        catalogue_copy.backup(self.source, self.target)

    def test_repeat_backup_keeps_a_corrupt_staged_catalogue_and_its_log(self):
        catalogue_copy.backup(self.source, self.target)
        with closing(sqlite3.connect(self.target)) as staged:
            (page_size,) = staged.execute('PRAGMA page_size').fetchone()
            (page,) = staged.execute("SELECT rootpage FROM sqlite_schema WHERE name='future_table'").fetchone()
        self.hot_wal(self.target)
        db, wal = (Path(self.target + suffix) for suffix in ('', '-wal'))
        # Damage the header of a table page that the writer did not update.
        with db.open('r+b') as file:
            file.seek((page - 1) * page_size)
            file.write(b'\x00')
        before = db.read_bytes(), wal.read_bytes()

        for _ in range(2):
            with self.assertRaisesRegex(Refused, 'database-busy'):
                catalogue_copy.backup(self.source, self.target)
            self.assertEqual((db.read_bytes(), wal.read_bytes()), before)
            self.assertFalse(Path(self.target + '.partial').exists())

    def test_repeat_backup_rolls_back_a_hot_journal_before_replacing_the_staged_catalogue(self):
        catalogue_copy.backup(self.source, self.target)
        # A writer in rollback-journal mode spills uncommitted pages into the staged catalogue
        # and dies: the hot journal holds the only record of what those pages were.
        code = textwrap.dedent(f"""
            import os, sqlite3
            db = sqlite3.connect({self.target!r}, isolation_level=None)
            db.execute('PRAGMA journal_mode=DELETE')
            db.execute('PRAGMA cache_size=1')
            db.execute('BEGIN')
            db.executemany('INSERT INTO recordings VALUES(?,?,?)',
                           [(f'uncommitted-{{i}}', '/made-up/' + 'x' * 400, 'u') for i in range(400)])
            os._exit(0)
            """)
        subprocess.run([sys.executable, '-I', '-B', '-c', code], check=True, timeout=60)
        journal = Path(self.target + '-journal')
        self.assertGreater(journal.stat().st_size, 0)
        with closing(sqlite3.connect(self.source, isolation_level=None)) as source:
            source.executemany('INSERT INTO recordings VALUES(?,?,?)', [(f'new-{i}', '/made-up/' + 'y' * 400, 'n') for i in range(400)])

        catalogue_copy.backup(self.source, self.target)

        self.assertFalse(journal.exists())
        with closing(sqlite3.connect(self.target)) as staged:
            self.assertEqual(staged.execute('PRAGMA integrity_check').fetchall(), [('ok',)])
            self.assertEqual(staged.execute("SELECT COUNT(*) FROM recordings WHERE id LIKE 'new-%'").fetchone()[0], 400)
            self.assertEqual(staged.execute("SELECT COUNT(*) FROM recordings WHERE id LIKE 'uncommitted-%'").fetchone()[0], 0)
        self.assertEqual(sorted(p.name for p in self.new.iterdir()), ['frames', 'session-search.sqlite3'])

    def test_a_good_copy_compares_same_and_moved_paths_are_mapped(self):
        self.staged()
        report = self.compare()
        self.assertEqual(report['differences'], [])
        self.assertEqual(report['references'], {'named': 2, 'missing': 0})
        self.assertEqual(report['tables']['future_table'], 1)
        self.assertEqual(report['counts']['items'], 1)
        self.assertEqual(report['oldPathsLeft'], {})

    def tampered(self, statement):
        self.staged()
        db = sqlite3.connect(self.target, isolation_level=None)
        db.execute(statement)
        db.close()
        return self.compare()['differences']

    def test_every_kind_of_change_is_seen(self):
        self.assertIn('passages', self.tampered("UPDATE passages SET text='changed'"))

    def test_a_changed_vector_is_seen(self):
        self.assertIn('passages', self.tampered("UPDATE passages SET text_vector=x'00'"))

    def test_a_lost_row_is_seen(self):
        self.assertIn('recordings', self.tampered('DELETE FROM recordings'))

    def test_a_table_the_code_has_never_heard_of_is_seen(self):
        self.assertIn('future_table', self.tampered("UPDATE future_table SET value=x'01'"))

    def test_a_changed_research_snapshot_is_seen(self):
        self.assertIn('research_operations', self.tampered("UPDATE research_operations SET snapshot='{}'"))

    def test_a_lost_frame_is_seen(self):
        self.staged()
        (self.new / 'frames/a.jpg').unlink()
        self.assertIn('references', self.compare()['differences'])

    def test_stored_old_paths_the_relocation_does_not_know_are_reported(self):
        db = sqlite3.connect(self.source, isolation_level=None)
        db.execute("UPDATE future_table SET value=?", (f'{self.old}/imports/a.wav',))
        db.close()
        self.staged()
        self.assertEqual(self.compare()['oldPathsLeft'], {'future_table.value': 1})

    def test_a_link_in_place_of_the_target_folder_cannot_delete_the_original(self):
        self.hot_wal(self.source)
        keep = {suffix: Path(self.source + suffix).read_bytes() for suffix in ('', '-wal')}
        link = self.tmp / 'staging-link'
        link.symlink_to(self.old)
        with self.assertRaises(Refused):
            catalogue_copy.backup(self.source, str(link / 'session-search.sqlite3'))
        self.assertEqual({suffix: Path(self.source + suffix).read_bytes() for suffix in keep}, keep)

    def test_the_target_may_not_be_the_source_or_its_folder_by_any_name(self):
        same_folder = str(self.old / 'copy.sqlite3')
        (self.old / 'inner').mkdir()
        inside = str(self.old / 'inner/copy.sqlite3')
        os.link(self.source, self.target)
        for target in (self.source, same_folder, inside, self.target):
            with self.assertRaises(Refused):
                catalogue_copy.backup(self.source, target)
        os.unlink(self.target)
        with self.assertRaises(Refused):
            catalogue_copy.compare(self.source, same_folder, [str(self.old)], str(self.new), str(self.new))
        self.assertTrue(os.path.exists(self.source))

    def test_a_relocation_never_writes_a_catalogue_inside_what_it_moves_from(self):
        link = self.tmp / 'staging-link'
        link.symlink_to(self.old)
        with self.assertRaises(Refused):
            relocate(str(link / 'session-search.sqlite3'), [str(self.old)], str(self.new))
        db = sqlite3.connect(self.source)
        self.assertEqual(db.execute('SELECT path FROM recordings').fetchone()[0], str(self.old / 'frames/a.jpg'))
        db.close()

    def bind(self, recording, location, root=None):
        """A real checked binding to `location` in the old catalogue."""
        location, root = Path(location), Path(root or self.old)
        key = b'k' * 32
        names = location.relative_to(root).parts
        ancestors = [list(self._identity(root.joinpath(*names[:depth + 1]))) for depth in range(len(names) - 1)]
        stored = dict(root=str(root), device=os.stat(root).st_dev, inode=os.stat(root).st_ino, key=key.hex(), names=list(names), ancestors=ancestors,
                      revision=revision_of(key, os.stat(location)) if location.exists() else 'none')
        db = sqlite3.connect(self.source, isolation_level=None)
        db.execute('CREATE TABLE IF NOT EXISTS canonical_source_bindings (recording_id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, binding TEXT NOT NULL)')
        digest = hashlib.sha256(location.read_bytes()).hexdigest() if location.exists() else '0' * 64
        db.execute('INSERT INTO canonical_source_bindings VALUES(?,?,?)', (recording, digest, json.dumps(stored)))
        db.close()
        return digest

    @staticmethod
    def _identity(path):
        seen = os.stat(path)
        return seen.st_dev, seen.st_ino

    def published(self):
        """Staged in `new`, naming where it will be published. The folder moves there last."""
        published = self.tmp / 'published'
        catalogue_copy.backup(self.source, self.target)
        relocate(self.target, [str(self.old)], str(published))
        return published, catalogue_copy.rebind(self.target, [str(self.old)], str(published), str(self.new))

    def test_a_source_in_the_old_folder_plays_from_its_copy_with_the_old_file_gone(self):
        (self.old / 'imports').mkdir()
        (self.new / 'imports').mkdir()
        for folder in (self.old, self.new):
            (folder / 'imports/talk.wav').write_bytes(b'made-up talk')
        digest = self.bind('r', self.old / 'imports/talk.wav')
        published, result = self.published()
        self.assertEqual(result, {'rebound': 1, 'unbound': []})
        report = catalogue_copy.compare(self.source, self.target, [str(self.old)], str(self.new), str(published))
        self.assertEqual(report['differences'], [])
        os.rename(self.new, published)
        (self.old / 'imports/talk.wav').unlink()

        @contextmanager
        def database():
            db = sqlite3.connect(published / 'session-search.sqlite3')
            db.row_factory = sqlite3.Row
            yield db
            db.close()
        bound = binding_for('r', database=database)
        self.assertEqual((bound[0], bound[1]['root']), (digest, str(published)))
        self.assertEqual(self._identity(published), (bound[1]['device'], bound[1]['inode']))
        with open_bound(bound) as handle:
            self.assertEqual(handle.read(0, 100), b'made-up talk')
        source = sqlite3.connect(self.source)
        self.assertEqual(json.loads(source.execute('SELECT binding FROM canonical_source_bindings').fetchone()[0])['root'], str(self.old), 'Only the copy changes.')
        source.close()

    def test_a_rebound_source_must_still_open_at_its_recorded_hash(self):
        (self.old / 'imports').mkdir()
        (self.new / 'imports').mkdir()
        for folder in (self.old, self.new):
            (folder / 'imports/talk.wav').write_bytes(b'made-up talk')
        self.bind('r', self.old / 'imports/talk.wav')
        published, _ = self.published()
        (self.new / 'imports/talk.wav').write_bytes(b'changed talk')
        report = catalogue_copy.compare(self.source, self.target, [str(self.old)], str(self.new), str(published))
        self.assertIn('bindings', report['differences'])

    def test_a_source_that_cannot_be_rebound_is_listed_and_one_outside_is_left_alone(self):
        outside = self.tmp / 'elsewhere'
        outside.mkdir()
        (outside / 'kept.wav').write_bytes(b'external')
        (self.old / 'imports').mkdir()
        (self.old / 'imports/lost.wav').write_bytes(b'in old only')
        (self.old / 'imports/differs.wav').write_bytes(b'one thing')
        (self.new / 'imports').mkdir()
        (self.new / 'imports/differs.wav').write_bytes(b'another')
        self.bind('outside', outside / 'kept.wav', outside)
        self.bind('lost', self.old / 'imports/lost.wav')
        self.bind('differs', self.old / 'imports/differs.wav')
        db = sqlite3.connect(self.source, isolation_level=None)
        db.execute("INSERT INTO canonical_source_bindings VALUES('garbled','0','not json')")
        stored = db.execute("SELECT binding FROM canonical_source_bindings WHERE recording_id='outside'").fetchone()[0]
        db.close()
        _, result = self.published()
        self.assertEqual(result, {'rebound': 0, 'unbound': ['differs', 'garbled', 'lost']})
        copy = sqlite3.connect(self.target)
        self.assertEqual(copy.execute("SELECT binding FROM canonical_source_bindings WHERE recording_id='outside'").fetchone()[0], stored)
        copy.close()

    def kill_during(self, body):
        code = textwrap.dedent(f"""
            import os, sqlite3, sys
            sys.path.insert(0, {str(ROOT)!r})
            from rag_worker import catalogue_copy, desktop_relocation
            source, target, old, new = {self.source!r}, {self.target!r}, {str(self.old)!r}, {str(self.new)!r}
            """) + textwrap.dedent(body)
        self.assertEqual(subprocess.run([sys.executable, '-I', '-B', '-c', code], timeout=60).returncode, 9)

    def test_a_process_killed_inside_the_backup_leaves_nothing_a_rerun_trips_on(self):
        self.kill_during("""
            real = sqlite3.Connection.backup
            class Dying(sqlite3.Connection):
                def backup(self, target, **kw):
                    real(self, target, **kw)
                    os._exit(9)
            connect = sqlite3.connect
            sqlite3.connect = lambda *a, **k: connect(*a, factory=Dying, **k)
            catalogue_copy.backup(source, target)
            """)
        self.assertFalse(os.path.exists(self.target), 'The name is taken only by a whole copy.')
        self.staged()
        self.assertEqual(self.compare()['differences'], [])

    def test_a_process_killed_inside_the_relocation_rolls_back_and_a_rerun_completes(self):
        catalogue_copy.backup(self.source, self.target)
        self.kill_during("""
            desktop_relocation._remaining = lambda *a: os._exit(9)
            desktop_relocation.relocate(target, [old], new)
            """)
        db = sqlite3.connect(self.target)
        self.assertEqual(db.execute('SELECT path FROM recordings').fetchone()[0], str(self.old / 'frames/a.jpg'))
        db.close()
        relocate(self.target, [str(self.old)], str(self.new))
        self.assertEqual(self.compare()['differences'], [])
        relocate(self.target, [str(self.old)], str(self.new))
        self.assertEqual(self.compare()['differences'], [], 'Repeating a finished relocation changes nothing.')


class DesktopRelocationTests(unittest.TestCase):
    run_engine = test_grounded_research.GroundedResearchTests.run_engine

    def test_relocated_copy_keeps_research_current_and_original_unchanged(self):
        self.run_engine(test_grounded_research.GroundedResearchTests.FIXTURE + '''
import os, shutil, subprocess, sys, tempfile
from rag_worker.research_storage import load_result
from rag_worker.research_evidence import snapshot_current
from rag_worker.desktop_relocation import relocate, Refused
import atexit
# Beside the data folder (a copy may not sit inside its original), removed on any outcome.
scratch = Path(tempfile.mkdtemp(prefix='relocation-', dir=DATA.parent)).resolve()
atexit.register(shutil.rmtree, scratch, True)
external = scratch / 'external'; external.mkdir()
outside = external / 'talk.wav'; outside.write_bytes(b'synthetic external original')
still = source('still', kind='image')
with database() as db:
    digest = hashlib.sha256(outside.read_bytes()).hexdigest()
    db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,status,source_name,media_kind,has_audio,index_version,visual_complete) VALUES('talk','talk',?,?,10,0,'indexed','talk.wav','audio',1,3,1)", (str(outside), digest))
    db.execute("INSERT INTO passages(id,recording_id,start,end,text,frame) VALUES('talk0','talk',0,10,'The grant was refused.',NULL)")
done = service.run(ResearchInput(operation='summarise-selected', source_ids=['still', 'talk'], agent='fixture'))
stale = service.run(ResearchInput(operation='summarise-source', source_ids=['talk'], agent='fixture'))
assert done['state'] == 'complete' and stale['state'] == 'complete', (done.get('state'), done.get('error'), stale.get('state'), stale.get('error'))
with database() as db:
    db.execute("UPDATE passages SET text='Edited after the summary.' WHERE id='talk0'")
assert snapshot_current(load_result(done['id'])[1]) is False  # both now mention edited talk0
with database() as db:
    db.execute("UPDATE passages SET text='The grant was refused.' WHERE id='talk0'")
assert snapshot_current(load_result(done['id'])[1]) is True
# Make one snapshot genuinely stale before the move; it must stay stale after it.
with database() as db:
    row = db.execute('SELECT snapshot FROM research_operations WHERE id=?', (stale['id'],)).fetchone()
    old = json.loads(row[0]); old['scope_fingerprint'] = '0' * 64
    db.execute('UPDATE research_operations SET snapshot=? WHERE id=?', (json.dumps(old), stale['id']))
database_file = DATA / 'session-search.sqlite3'
original = {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in DATA.iterdir() if p.is_file()}
new = scratch / 'support'
shutil.copytree(DATA, new, ignore=shutil.ignore_patterns('*-shm'))
result = relocate(str(new / 'session-search.sqlite3'), [str(DATA)], str(new))
assert result['sources'] == 1 and result['frames'] == 1 and result['recertified'] == 1, result
assert result['recordings'] == 2 and result['passages'] == 2 and result['research'] == 2, result
assert original == {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in DATA.iterdir() if p.is_file() and p.name in original}
assert not (new / 'session-search.sqlite3-wal').exists() or (new / 'session-search.sqlite3-wal').stat().st_size == 0
try:
    relocate(str(new / 'session-search.sqlite3'), [str(new)], str(new))
    raise AssertionError('a relocation onto itself was accepted')
except Refused:
    pass
check = """
import json, sys
from rag_worker.storage import database, initialise
from rag_worker.research_storage import load_result
from rag_worker.research_evidence import snapshot_current
initialise()
done, stale, new, external, still = sys.argv[1:6]
result, snapshot = load_result(done)
assert snapshot_current(snapshot) is True, 'relocated research is no longer current'
with database() as db:
    rows = {r['id']: r for r in db.execute('SELECT id,path FROM recordings')}
    frame = db.execute("SELECT frame FROM passages WHERE recording_id='still'").fetchone()[0]
assert rows['talk']['path'] == external and rows['still']['path'] == new + '/' + still
assert frame == new + '/' + still
assert all(c['frame'] is None or (c['frame'].startswith(new) and c['frame_stat'] is None) for c in snapshot['chunks'])
assert snapshot_current(load_result(stale)[1]) is False, 'a stale snapshot became current'
open(new + '/' + still, 'ab').write(b'changed')
assert snapshot_current(snapshot) is False, 'a changed relocated frame was accepted'
"""
env = dict(os.environ, SESSION_SEARCH_DATA=str(new))
run = subprocess.run([sys.executable, '-c', check, done['id'], stale['id'], str(new), str(outside), still.name], env=env, capture_output=True, text=True)
assert run.returncode == 0, run.stdout + run.stderr
''')


if __name__ == '__main__':
    unittest.main()
