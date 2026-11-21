"""Synthetic registration transactions; no installed data."""
import contextlib
import os
from pathlib import Path
import shutil
import sqlite3
import tempfile
import time
import unittest
from unittest.mock import patch

from test_browse_access import png
from rag_worker.browse_locations import LocationRegistry, BrowseError
from tests.engine_test_tools import require_tool

class RegistrationTests(unittest.TestCase):
    def setUp(self):
        from rag_worker.browse_registration import RegistrationOperations
        root = Path(__file__).resolve().parents[1] / '.build'
        root.mkdir(exist_ok=True)
        self.base = Path(tempfile.mkdtemp(prefix='registration-', dir=root))
        self.addCleanup(shutil.rmtree, self.base)
        self.root = self.base / 'sources'
        self.root.mkdir()
        png(self.root / 'one.png')
        self.registry = LocationRegistry()
        self.addCleanup(self.registry.close)
        st = self.root.stat()
        lid = self.registry.grant(str(self.root), str(st.st_dev), str(st.st_ino))['locationId']
        deadline = time.monotonic() + 5
        while self.registry.state(lid)['discovery'] != 'complete':
            self.assertLess(time.monotonic(), deadline)
            time.sleep(.01)
        item = self.registry.page(lid)['items'][0]
        self.ref = {k:item[k] for k in ('locationId','itemId','revision')}
        self.dbpath = self.base / 'session-search.sqlite3'
        with self.database() as db:
            db.execute("CREATE TABLE recordings(id TEXT PRIMARY KEY,title TEXT,path TEXT,sha256 TEXT,duration REAL,has_video INTEGER,source_name TEXT,has_audio INTEGER,media_kind TEXT,width INTEGER,height INTEGER,mime_type TEXT,size_bytes INTEGER,error TEXT)")
        self.ops = RegistrationOperations(self.registry, database=self.database, admission=self.admission)

    @contextlib.contextmanager
    def database(self):
        db=sqlite3.connect(self.dbpath, timeout=5)
        db.row_factory=sqlite3.Row
        try:
            yield db
            db.commit()
        except BaseException:
            db.rollback()
            raise
        finally:
            db.close()

    @contextlib.contextmanager
    def admission(self):
        yield

    def count(self, table):
        with self.database() as db:
            return db.execute('SELECT count(*) FROM ' + table).fetchone()[0]

    def review(self):
        return self.ops.review([self.ref])

    def test_review_cancel_never_register(self):
        r=self.review()
        self.assertEqual(self.count('recordings'),0)
        self.assertEqual(self.ops.cancel(r['operationId'],r['confirmation'])['state'],'cancelled')
        with self.assertRaises(BrowseError):
            self.ops.confirm(r['operationId'],r['confirmation'])
        self.assertEqual(self.count('recordings'),0)

    def test_bad_png_checksum_is_an_item_refusal(self):
        source = self.root / 'one.png'
        content = bytearray(source.read_bytes())
        index = content.index(b'IDAT')
        length = int.from_bytes(content[index - 4:index], 'big')
        content[index + 4 + length] ^= 1
        source.write_bytes(content)
        st = self.root.stat()
        location = self.registry.grant(str(self.root), str(st.st_dev), str(st.st_ino))['locationId']
        deadline = time.monotonic() + 5
        while self.registry.state(location)['discovery'] != 'complete':
            self.assertLess(time.monotonic(), deadline)
            time.sleep(.01)
        item = self.registry.page(location)['items'][0]
        ref = {key: item[key] for key in ('locationId', 'itemId', 'revision')}
        review = self.ops.review([ref])
        self.assertEqual(review['ready'], 0)
        self.assertEqual([failure['source'] for failure in review['failures']], [ref])
        self.assertEqual(self.ops.outcome(review['operationId'])['state'], 'reviewed')
        self.assertEqual(self.count('recordings'), 0)

    @unittest.skipUnless(os.path.isfile('/usr/bin/sips'), 'macOS HEIC conversion unavailable')
    def test_heic_with_heif_extension_registers_under_its_checked_original_binding(self):
        from test_task_runner import heic
        source = self.root / 'phone.heif'
        original = heic()
        source.write_bytes(original)
        granted = self.root.stat()
        location = self.registry.grant(str(self.root), str(granted.st_dev), str(granted.st_ino))['locationId']
        deadline = time.monotonic() + 5
        while self.registry.state(location)['discovery'] != 'complete':
            self.assertLess(time.monotonic(), deadline)
            time.sleep(.01)
        item = next(row for row in self.registry.page(location)['items'] if row['name'] == source.name)
        ref = {key: item[key] for key in ('locationId', 'itemId', 'revision')}
        with patch('rag_worker.storage.DATA', self.base):
            reviewed = self.ops.review([ref])
            self.assertEqual(reviewed['ready'], 1, reviewed['failures'])
            added = self.ops.confirm(reviewed['operationId'], reviewed['confirmation'])
        self.assertEqual(added['counts']['added'], 1)
        with self.database() as db:
            row = db.execute('SELECT mime_type,width,height,size_bytes FROM recordings').fetchone()
            self.assertEqual(tuple(row), ('image/heic', 16, 12, len(original)))
        self.assertEqual(self.count('canonical_source_bindings'), 1)
        self.assertEqual(source.read_bytes(), original)
        self.assertFalse(list(self.base.glob('.convert-*')))

    def test_confirm_replay_restart_and_duplicate_identity(self):
        r=self.review()
        result=self.ops.confirm(r['operationId'],r['confirmation'])
        self.assertEqual(result['state'],'committed')
        self.assertEqual(result['counts']['added'],1)
        self.assertEqual(self.ops.confirm(r['operationId'],r['confirmation']),result)
        from rag_worker.browse_registration import RegistrationOperations
        other=RegistrationOperations(self.registry,database=self.database,admission=self.admission)
        self.assertEqual(other.outcome(r['operationId']),result)
        r2=other.review([self.ref])
        duplicate=other.confirm(r2['operationId'],r2['confirmation'])
        self.assertEqual(duplicate['counts']['duplicates'],1)
        self.assertEqual(duplicate['mapping'][0]['catalogueId'],result['mapping'][0]['catalogueId'])
        self.assertEqual(self.count('recordings'),1)
        self.assertEqual(self.count('canonical_source_bindings'),1)

    def test_changed_leaf_refuses_before_read(self):
        r=self.review()
        outside=self.base/'sentinel.png'
        png(outside,colour='blue')
        inode=outside.stat().st_ino
        (self.root/'one.png').unlink()
        (self.root/'one.png').symlink_to(outside)
        from rag_worker import source_handles
        original=source_handles._pread
        reads=[]
        def read(fd,n,offset):
            reads.append(os.fstat(fd).st_ino)
            return original(fd,n,offset)
        with patch.object(source_handles,'_pread',read):
            outcome=self.ops.confirm(r['operationId'],r['confirmation'])
        self.assertEqual(outcome['state'],'failed')
        self.assertNotIn(inode,reads)
        self.assertEqual(self.count('recordings'),0)

    def test_rollback_and_lost_response(self):
        r=self.review()
        def fail(phase):
            if phase=='before_commit': raise RuntimeError('synthetic crash')
        self.ops.checkpoint=fail
        with self.assertRaises(RuntimeError): self.ops.confirm(r['operationId'],r['confirmation'])
        self.assertEqual(self.count('recordings'),0)
        self.assertEqual(self.count('canonical_source_bindings'),0)
        self.assertEqual(self.ops.outcome(r['operationId'])['state'],'interrupted')
        r=self.review()
        self.ops.checkpoint=lambda phase: (_ for _ in ()).throw(RuntimeError('lost reply')) if phase=='after_commit' else None
        with self.assertRaises(RuntimeError): self.ops.confirm(r['operationId'],r['confirmation'])
        self.assertEqual(self.ops.outcome(r['operationId'])['state'],'committed')
        self.assertEqual(self.count('recordings'),1)

    def test_expired_and_forged_confirmation(self):
        r=self.review()
        with self.assertRaises(BrowseError): self.ops.confirm(r['operationId'],'0'*64)
        self.ops.clock=lambda: 10**20
        with self.assertRaises(BrowseError): self.ops.confirm(r['operationId'],r['confirmation'])
        self.assertEqual(self.count('recordings'),0)

    def test_concurrent_duplicate_confirms_have_one_commit(self):
        import concurrent.futures
        r=self.review()
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            results=list(pool.map(lambda _: self.ops.confirm(r['operationId'],r['confirmation']),range(8)))
        self.assertTrue(all(x==results[0] for x in results))
        self.assertEqual(self.count('recordings'),1)
        self.assertEqual(self.count('canonical_source_bindings'),1)

    def test_binding_reader_refuses_ancestor_swap_without_sentinel_read(self):
        from rag_worker.source_bindings import binding_for, open_bound
        from rag_worker.source_handles import SourceRefused
        r=self.review()
        result=self.ops.confirm(r['operationId'],r['confirmation'])
        binding=binding_for(result['mapping'][0]['catalogueId'],database=self.database)
        with open_bound(binding) as handle:
            self.assertGreater(len(handle.read_all(1024)),0)
        original=self.base/'original'
        self.root.rename(original)
        self.root.mkdir()
        sentinel=self.root/'one.png'
        png(sentinel,colour='blue')
        inode=sentinel.stat().st_ino
        from rag_worker import source_handles
        real=source_handles._pread
        read=[]
        def spy(fd,n,offset):
            read.append(os.fstat(fd).st_ino)
            return real(fd,n,offset)
        with patch.object(source_handles,'_pread',spy),self.assertRaises(SourceRefused):
            with open_bound(binding): pass
        self.assertNotIn(inode,read)

    def test_lease_refusal_keeps_review_unconsumed(self):
        r=self.review()
        @contextlib.contextmanager
        def busy():
            raise BrowseError(409,'Busy')
            yield
        self.ops.admission=busy
        with self.assertRaises(BrowseError): self.ops.confirm(r['operationId'],r['confirmation'])
        self.assertEqual(self.ops.outcome(r['operationId'])['state'],'reviewed')
        self.assertEqual(self.count('recordings'),0)

    def test_fifo_and_replaced_file_never_read_sentinel(self):
        from rag_worker import source_handles
        r=self.review()
        (self.root/'one.png').unlink()
        os.mkfifo(self.root/'one.png')
        reads=[]
        with patch.object(source_handles,'_pread',lambda *args: reads.append(args)):
            result=self.ops.confirm(r['operationId'],r['confirmation'])
        self.assertEqual(result['state'],'failed')
        self.assertEqual(reads,[])
        self.assertEqual(self.count('recordings'),0)

    def test_partial_mapping_only_claims_committed_source(self):
        bad=self.root/'bad.png'
        bad.write_bytes(b'not a picture')
        # A fresh grant discovers the explicitly selected malformed source.
        st=self.root.stat()
        lid=self.registry.grant(str(self.root),str(st.st_dev),str(st.st_ino))['locationId']
        deadline=time.monotonic()+5
        while self.registry.state(lid)['discovery']!='complete':
            self.assertLess(time.monotonic(),deadline)
            time.sleep(.01)
        refs=[{k:x[k] for k in ('locationId','itemId','revision')} for x in self.registry.page(lid)['items']]
        r=self.ops.review(refs)
        self.assertEqual(r['ready'],1)
        result=self.ops.confirm(r['operationId'],r['confirmation'])
        self.assertEqual(result['counts'],{'added':1,'duplicates':0,'repaired':0})
        self.assertEqual(len(result['failures']),1)
        self.assertEqual(len(result['mapping']),1)

    def test_engine_epoch_change_invalidates_review(self):
        r=self.review()
        self.registry.epoch='0'*32
        with self.assertRaises(BrowseError): self.ops.confirm(r['operationId'],r['confirmation'])
        self.assertEqual(self.count('recordings'),0)

    def test_bundled_descriptor_probe_registers_synthetic_wav(self):
        from test_browse_access import wav_bytes,BUNDLED_FFPROBE
        self.ops.ffprobe = require_tool(self, 'bundled ffprobe', BUNDLED_FFPROBE)
        (self.root/'tone.wav').write_bytes(wav_bytes())
        st=self.root.stat()
        lid=self.registry.grant(str(self.root),str(st.st_dev),str(st.st_ino))['locationId']
        deadline=time.monotonic()+5
        while self.registry.state(lid)['discovery']!='complete':
            self.assertLess(time.monotonic(),deadline)
            time.sleep(.01)
        x=next(x for x in self.registry.page(lid)['items'] if x['name']=='tone.wav')
        r=self.ops.review([{k:x[k] for k in ('locationId','itemId','revision')}])
        self.assertEqual(r['ready'],1)
        self.assertEqual(self.ops.confirm(r['operationId'],r['confirmation'])['counts']['added'],1)

    def test_process_death_commit_boundary(self):
        for phase in ('before_commit','after_commit'):
            with self.subTest(phase=phase):
                r=self.review()
                pid=os.fork()
                if pid==0:
                    self.ops.checkpoint=lambda current: os._exit(73) if current==phase else None
                    self.ops.confirm(r['operationId'],r['confirmation'])
                    os._exit(74)
                _,status=os.waitpid(pid,0)
                self.assertEqual(os.waitstatus_to_exitcode(status),73)
                result=self.ops.outcome(r['operationId'])
                self.assertEqual(result['state'],'interrupted' if phase=='before_commit' else 'committed')
                self.assertEqual(self.count('recordings'),0 if phase=='before_commit' else 1)
                self.assertEqual(self.count('canonical_source_bindings'),0 if phase=='before_commit' else 1)

    def test_superseded_job_status_does_not_change_outcome(self):
        r=self.review()
        result=self.ops.confirm(r['operationId'],r['confirmation'])
        (self.base/'desktop-job.json').write_text('{"state":"idle","import_id":"another-job"}')
        self.assertEqual(self.ops.outcome(r['operationId']),result)

    def test_public_http_review_confirm_outcome_auth_and_redaction(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from rag_worker import browse_api
        from rag_worker.request_security import PrivateRequestMiddleware
        app=FastAPI()
        app.include_router(browse_api.router)
        app.add_middleware(PrivateRequestMiddleware,token='synthetic-token',hosts={'testserver'})
        with patch.object(browse_api,'registration',self.ops),TestClient(app) as client:
            route='/api/browse/registration/'
            self.assertEqual(client.post(route+'review',json={'selection':[self.ref]}).status_code,401)
            headers={'Authorization':'Bearer synthetic-token'}
            self.assertEqual(client.post(route+'review',json={'selection':[self.ref]},headers=headers|{'Origin':'https://outside.invalid'}).status_code,403)
            bad=client.post(route+'review',json={'selection':[self.ref|{'path':'/private/sentinel'}]},headers=headers)
            self.assertEqual(bad.status_code,422)
            self.assertNotIn('sentinel',bad.text)
            self.assertEqual(client.post(route+'review',content=b'x'*(128*1024+1),headers=headers).status_code,413)
            response=client.post(route+'review',json={'selection':[self.ref]},headers=headers)
            self.assertEqual(response.status_code,200,response.text)
            review=response.json()
            authority={k:review[k] for k in ('operationId','confirmation')}
            response=client.post(route+'confirm',json=authority,headers=headers)
            self.assertEqual(response.status_code,200,response.text)
            self.assertEqual(response.json()['state'],'committed')
            self.assertEqual(client.get(route+review['operationId'],headers=headers).json(),response.json())
            self.assertNotIn(str(self.root),response.text)

    def test_missing_canonical_source_is_repaired_with_same_identity(self):
        r=self.review()
        first=self.ops.confirm(r['operationId'],r['confirmation'])
        canonical=first['mapping'][0]['catalogueId']
        # Same deeply verified content at a new explicitly granted root.
        new=self.base/'new'
        new.mkdir()
        shutil.copyfile(self.root/'one.png',new/'renamed.png')
        shutil.rmtree(self.root)
        st=new.stat()
        lid=self.registry.grant(str(new),str(st.st_dev),str(st.st_ino))['locationId']
        deadline=time.monotonic()+5
        while self.registry.state(lid)['discovery']!='complete':
            self.assertLess(time.monotonic(),deadline)
            time.sleep(.01)
        x=self.registry.page(lid)['items'][0]
        r=self.ops.review([{k:x[k] for k in ('locationId','itemId','revision')}])
        result=self.ops.confirm(r['operationId'],r['confirmation'])
        self.assertEqual(result['mapping'][0]['catalogueId'],canonical)
        self.assertEqual(result['mapping'][0]['action'],'repaired')
        from rag_worker.source_bindings import binding_for,open_bound
        with open_bound(binding_for(canonical,database=self.database)) as handle:
            self.assertGreater(len(handle.read_all(1024)),0)

    def test_canonical_image_reader_obeys_binding_after_swap(self):
        from rag_worker import storage,source_handles
        from rag_worker.media_sources import read_image
        r=self.review()
        result=self.ops.confirm(r['operationId'],r['confirmation'])
        sentinel=self.base/'sentinel.png'
        png(sentinel,colour='blue')
        inode=sentinel.stat().st_ino
        image=self.root/'one.png'
        image.unlink()
        image.symlink_to(sentinel)
        reads=[]
        original=source_handles._pread
        def spy(fd,n,offset):
            reads.append(os.fstat(fd).st_ino)
            return original(fd,n,offset)
        with patch.object(storage,'database',self.database),patch.object(storage,'DATA',self.base),patch.object(storage,'DESKTOP',True),patch.object(source_handles,'_pread',spy):
            with self.assertRaises(ValueError): read_image(image)
        self.assertNotIn(inode,reads)

    def test_selection_bound_and_no_path_input(self):
        from pydantic import ValidationError
        from rag_worker.browse_registration import RegistrationReviewRequest
        for selection in ([],[self.ref]*513,[self.ref|{'path':'/private/no'}]):
            with self.assertRaises(ValidationError): RegistrationReviewRequest(selection=selection)
        with self.assertRaises(BrowseError): self.ops.review([self.ref,self.ref])

    def test_research_hash_and_legacy_duplicate_check_respect_binding(self):
        from rag_worker import storage,source_handles
        from rag_worker.media_sources import source_matches
        from rag_worker.research_evidence import file_hash
        r=self.review()
        self.ops.confirm(r['operationId'],r['confirmation'])
        image=self.root/'one.png'
        sentinel=self.base/'sentinel.png'
        png(sentinel,colour='blue')
        inode=sentinel.stat().st_ino
        image.unlink()
        image.symlink_to(sentinel)
        original=source_handles._pread
        reads=[]
        def spy(fd,n,offset):
            reads.append(os.fstat(fd).st_ino)
            return original(fd,n,offset)
        with patch.object(storage,'database',self.database),patch.object(storage,'DATA',self.base),patch.object(storage,'DESKTOP',True),patch.object(source_handles,'_pread',spy):
            with self.assertRaises(OSError): file_hash(image)
            self.assertFalse(source_matches(image,'0'*64))
        self.assertNotIn(inode,reads)

    def test_cancel_during_admitted_deep_check_leaves_no_rows(self):
        import concurrent.futures,threading
        r=self.review()
        entered,release=threading.Event(),threading.Event()
        original=self.ops._read
        def paused(ref):
            entered.set()
            self.assertTrue(release.wait(5))
            return original(ref)
        self.ops._read=paused
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            confirm=pool.submit(self.ops.confirm,r['operationId'],r['confirmation'])
            self.assertTrue(entered.wait(5))
            cancel=pool.submit(self.ops.cancel,r['operationId'],r['confirmation'])
            # Cancellation publishes its intent before waiting for worker completion.
            deadline=time.monotonic()+2
            while not getattr(self.ops,'_cancellations',{}).get(r['operationId'],threading.Event()).is_set():
                if time.monotonic()>deadline:
                    release.set()
                    self.fail('Cancellation was not delivered to the admitted operation')
                time.sleep(.01)
            release.set()
            self.assertEqual(confirm.result(5)['state'],'cancelled')
            self.assertEqual(cancel.result(5)['state'],'cancelled')
        self.assertEqual(self.count('recordings'),0)

    def test_reused_path_resolves_exact_canonical_and_legacy_digest(self):
        import hashlib
        from rag_worker import storage
        from rag_worker.media_sources import read_image, source_matches
        from rag_worker.research_evidence import file_hash, file_identity
        from rag_worker.source_bindings import binding_for
        from rag_worker.source_handles import SourceRefused
        review = self.review()
        first = self.ops.confirm(review['operationId'], review['confirmation'])['mapping'][0]['catalogueId']
        image = self.root / 'one.png'
        image.unlink()
        png(image, colour='blue')
        st = self.root.stat()
        lid = self.registry.grant(str(self.root), str(st.st_dev), str(st.st_ino))['locationId']
        deadline = time.monotonic() + 5
        while self.registry.state(lid)['discovery'] != 'complete':
            self.assertLess(time.monotonic(), deadline)
            time.sleep(.01)
        item = self.registry.page(lid)['items'][0]
        review = self.ops.review([{k:item[k] for k in ('locationId','itemId','revision')}])
        second = self.ops.confirm(review['operationId'], review['confirmation'])['mapping'][0]['catalogueId']
        self.assertNotEqual(first, second)
        expected = hashlib.sha256(image.read_bytes()).hexdigest()
        with patch.object(storage, 'database', self.database), patch.object(storage, 'DATA', self.base), patch.object(storage, 'DESKTOP', True):
            self.assertEqual(hashlib.sha256(read_image(image, expected, recording_id=second)).hexdigest(), expected)
            self.assertEqual(hashlib.sha256(read_image(image, expected)).hexdigest(), expected)
            self.assertEqual(file_hash(image, recording_id=second), expected)
            self.assertEqual(file_identity(image, recording_id=second)[1], image.stat().st_ino)
            self.assertTrue(source_matches(image, expected, recording_id=second))
            with self.assertRaises(ValueError): read_image(image, recording_id=first)
            with self.assertRaises(OSError): file_hash(image, recording_id=first)
            with self.assertRaises(ValueError): read_image(image)
            with self.assertRaises(OSError): file_hash(image)
            with self.assertRaises(SourceRefused): binding_for(path=image)
            self.assertIsNone(binding_for('unbound-canonical', path=image))

            from fastapi import FastAPI
            from fastapi.testclient import TestClient
            with patch.object(storage, "DESKTOP", False):
                from rag_worker import api
            app = FastAPI()
            app.get('/api/media/{recording_id}')(api.media)
            app.get('/api/images/{recording_id}')(api.image_inspection)
            with patch.object(api, 'database', self.database), TestClient(app) as client:
                fresh = client.get('/api/media/' + second)
                self.assertEqual(fresh.status_code, 200)
                self.assertEqual(hashlib.sha256(fresh.content).hexdigest(), expected)
                self.assertEqual(client.get('/api/media/' + first).status_code, 409)
                self.assertEqual(client.get('/api/images/' + second).status_code, 200)
                self.assertEqual(client.get('/api/images/' + first).status_code, 409)
