"""Checked video derivatives stay immutable through indexing and inference."""
import base64
import contextlib
import io
import json
import os
from pathlib import Path
import sqlite3
import unittest
from unittest.mock import patch
import test_checked_media as base
from rag_worker import ingestion as ing, checked_transcription as ct, storage

class FrameSafetyTests(base.CheckedMediaTests):
    def row(self):
        return dict(id='video',path=str(self.video),sha256=self.bindings['video'][0],duration=2,has_video=1,has_audio=0,media_kind='video',title='synthetic')

    @contextlib.contextmanager
    def indexing(self, encode):
        from rag_worker import embeddings
        data=self.base/'data'; data.mkdir(exist_ok=True)
        db=sqlite3.connect(':memory:')
        db.executescript('CREATE TABLE passages(id,recording_id,start,end,text,frame,text_vector,frame_vector); CREATE TABLE recordings(id,status,transcript_source,error,visual_complete,index_version); INSERT INTO recordings(id) VALUES("video");')
        @contextlib.contextmanager
        def database(): yield db
        try:
            with patch.object(ing,'DATA',data),patch.object(storage,'DATA',data),patch.object(ing,'DESKTOP',False),patch.object(ing,'database',database),patch.object(ct,'binding_for',lambda ident:self.bindings.get(ident)),patch('rag_worker.source_bindings.binding_for',lambda ident,**kw:self.bindings.get(ident)),patch.object(embeddings,'encode',encode):
                yield data,db
        finally: db.close()

    def test_output_ancestor_refusal_has_zero_outside_entries(self):
        with self.indexing(lambda *a,**k:None) as (data,db):
            outside=self.base/'outside';outside.mkdir();(data/'frames').symlink_to(outside,target_is_directory=True)
            with self.assertRaises(Exception): ing.index_recording(self.row(),dict(engine='silent',cues=[]))
            self.assertEqual(list(outside.iterdir()),[])

    def test_publication_hash_embedding_replacement_windows(self):
        import numpy as np
        from rag_worker import checked_media as cm
        original=ing.extract_frame
        for replacement in ('symlink','fifo','oversize','regular'):
            with self.subTest(replacement=replacement):
                seen=[]; sentinel=self.base/'sentinel';sentinel.write_bytes(b'OUTSIDE SENTINEL')
                sentinel_inode=sentinel.stat().st_ino;reads=[];opens=[]
                real_read=Path.read_bytes;real_open=os.open
                def read(path):
                    if path.resolve()==sentinel: reads.append(str(path))
                    return real_read(path)
                def opened(path,*args,**kw):
                    fd=real_open(path,*args,**kw)
                    if os.fstat(fd).st_ino==sentinel_inode: opens.append(fd)
                    return fd
                def swap(recording,time,frame,**kw):
                    content=original(recording,time,frame,**kw)
                    frame.unlink()
                    if replacement=='symlink':frame.symlink_to(sentinel)
                    elif replacement=='fifo':os.mkfifo(frame)
                    elif replacement=='oversize':
                        with frame.open('wb') as f:f.truncate(cm.MAX_JPEG+1)
                    else:frame.write_bytes(b'replacement')
                    return content
                def encode(items,**kw):
                    self.assertIsInstance(items[0]['image'],bytes)
                    self.assertTrue(items[0]['image'].startswith(b'\xff\xd8'))
                    seen.extend(items)
                    # Another replacement at the actual embedding boundary cannot affect input.
                    for frame in (self.base/'data/frames/video').iterdir():
                        frame.unlink();frame.symlink_to(sentinel)
                    return np.ones((len(items),768),dtype=np.float32)
                with self.indexing(encode),patch.object(ing,'extract_frame',swap),patch.object(Path,'read_bytes',read),patch.object(os,'open',opened):
                    self.assertEqual(ing.index_recording(self.row(),dict(engine='silent',cues=[])),1)
                self.assertTrue(seen);self.assertEqual(reads,[]);self.assertEqual(opens,[])
                import shutil
                shutil.rmtree(self.base/'data')

    def test_real_index_cached_reuse_and_cancel(self):
        import numpy as np
        from rag_worker.source_handles import SourceRefused
        seen=[]
        def encode(items,**kw): seen.append(items[0]['image']);return np.ones((len(items),768),dtype=np.float32)
        with self.indexing(encode) as (data,db):
            for _ in range(2):self.assertEqual(ing.index_recording(self.row(),dict(engine='silent',cues=[])),1)
            self.assertEqual(seen[0],seen[1]);self.assertIsInstance(seen[0],bytes)
            with self.assertRaises(SourceRefused):ing.index_recording(self.row(),dict(engine='silent',cues=[]),cancelled=lambda:True)
            self.assertEqual(db.execute('SELECT count(*) FROM passages').fetchone()[0],1)

    def test_actual_local_and_remote_encoders_receive_prepared_bytes(self):
        import numpy as np
        import httpx
        from PIL import Image
        from rag_worker import embeddings as emb,desktop_inference as di
        from rag_worker.checked_media import frame_jpeg
        raw=frame_jpeg('video',1); seen=[]
        class Model:
            def encode(self,items,**kw):
                self_image=items[0]['image'];seen.append(self_image)
                assert isinstance(self_image,Image.Image)
                self_image.load()
                return np.ones((len(items),768),dtype=np.float32)
        with patch.object(emb,'DESKTOP',False),patch.object(emb,'model',return_value=Model()):emb.encode([{'image':raw}])
        with patch.object(di,'destination',return_value={'provider':'local'}),patch.object(di,'require_packages'),patch.dict(di._loaded,{'embedding':Model()}):
            with self.indexing(di.encode):
                ing.index_recording(self.row(),dict(engine='silent',cues=[]))
        expected={'synthetic':'identity'};payloads=[]
        def handler(request):
            payload=json.loads(request.content);payloads.append(payload)
            self.assertEqual(base64.b64decode(payload['inputs'][0]['image']),raw)
            return httpx.Response(200,json={'identity':expected,'vectors':np.ones((1,768)).tolist()})
        @contextlib.contextmanager
        def client(value):
            with httpx.Client(transport=httpx.MockTransport(handler),base_url='http://synthetic') as c:yield c
        with patch.object(di,'destination',return_value={'provider':'remote'}),patch.object(di,'remote_client',client),patch.object(di,'compatible',return_value=expected):
            with self.indexing(di.encode):
                ing.index_recording(self.row(),dict(engine='silent',cues=[]))
        self.assertEqual(len(seen),2);self.assertEqual(len(payloads),1)

    def test_cached_special_and_oversize_refuse(self):
        from rag_worker import checked_media as cm
        data=self.base/'data';directory=data/'frames/video';directory.mkdir(parents=True)
        frame=directory/'cached.jpg'
        with patch.object(storage,'DATA',data):
            for kind in ('fifo','oversize'):
                with self.subTest(kind=kind):
                    if kind=='fifo':os.mkfifo(frame)
                    else:
                        with frame.open('wb') as stream:stream.truncate(cm.MAX_JPEG+1)
                    try:
                        with self.assertRaises(Exception):cm.extract_frame({'id':'video'},1,frame)
                    finally:frame.unlink()


class HostedEngineFailureProbe(unittest.TestCase):
    def test_hosted_engine_reports_an_intentional_assertion_failure(self):
        self.fail('Intentional hosted engine gate qualification failure')
