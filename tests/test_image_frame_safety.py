"""Synthetic canonical still-image indexing and derivative substitution controls."""
import base64
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
from PIL import Image
from rag_worker import ingestion as ing, checked_media as cm, storage
from rag_worker.source_handles import RootBinding

class ImageFrameSafetyTests(unittest.TestCase):
    def setUp(self):
        scratch = Path(__file__).resolve().parents[1] / '.build'
        scratch.mkdir(exist_ok=True)
        self.tmp=tempfile.TemporaryDirectory(prefix='image-frame-', dir=scratch);self.addCleanup(self.tmp.cleanup)
        self.base=Path(self.tmp.name);self.data=self.base/'data';self.data.mkdir()
        self.source=self.base/'source';self.source.mkdir();self.image=self.source/'image.png'
        Image.new('RGB',(32,24),'red').save(self.image)
        root=RootBinding(str(self.source),b'x'*32)
        try:
            value=dict(root=str(self.source),key=(b'x'*32).hex(),device=root.identity[0],inode=root.identity[1],names=[self.image.name],revision=root.revision(self.image.stat()),ancestors=[])
        finally:root.close()

        self.binding=(hashlib.sha256(self.image.read_bytes()).hexdigest(),value)
        self.row=dict(id='image',path=str(self.image),sha256=self.binding[0])
        self.db=sqlite3.connect(':memory:');self.addCleanup(self.db.close)
        self.db.executescript('CREATE TABLE passages(id,recording_id,start,end,text,frame,text_vector,frame_vector); CREATE TABLE recordings(id,status,transcript_source,error,visual_complete,index_version); INSERT INTO recordings(id) VALUES("image");')
    @contextlib.contextmanager
    def indexing(self,encode):
        @contextlib.contextmanager
        def database():yield self.db
        with patch.object(ing,'DATA',self.data),patch.object(storage,'DATA',self.data),patch.object(ing,'DESKTOP',False),patch.object(ing,'database',database),patch.object(cm,'binding_for',return_value=self.binding),patch('rag_worker.source_bindings.binding_for',return_value=self.binding),patch('rag_worker.embeddings.encode',encode):yield
    def encode(self,items,**kw):
        import numpy as np
        self.assertIsInstance(items[0]['image'],bytes)
        return np.ones((len(items),768),dtype=np.float32)
    def test_ancestor_zero_outside_entries(self):
        outside=self.base/'outside';outside.mkdir();(self.data/'frames').symlink_to(outside)
        with self.indexing(self.encode):
            with self.assertRaises(Exception):ing.index_image(self.row)
        self.assertEqual(list(outside.iterdir()),[])
    def test_repeat_and_identity(self):
        with self.indexing(self.encode):
            for _ in range(2):self.assertEqual(ing.index_image(self.row),1)
        row=self.db.execute('SELECT recording_id,frame FROM passages').fetchone()
        self.assertEqual(row,('image',str(self.data/'frames/image/image-v1.jpg')))
        self.assertEqual(hashlib.sha256(self.image.read_bytes()).hexdigest(),self.binding[0])
    def test_swap_does_not_reopen(self):
        from rag_worker import media_sources
        sentinel=self.base/'sentinel';sentinel.write_bytes(b'OUTSIDE');inode=sentinel.stat().st_ino;opened=[]
        real_open=os.open;real_read=Path.read_bytes
        def opening(*a,**kw):
            fd=real_open(*a,**kw)
            if os.fstat(fd).st_ino==inode:opened.append('open')
            return fd
        def reading(path):
            if path.resolve()==sentinel:opened.append('read')
            return real_read(path)
        # The frozen source swaps at replace; repaired source swaps at publisher return.
        real_replace=Path.replace
        def replacing(path,target):
            result=real_replace(path,target);Path(target).unlink();Path(target).symlink_to(sentinel);return result
        publisher=getattr(cm,'publish_image_jpeg',None)
        def publishing(*a,**kw):
            raw=publisher(*a,**kw);frame=Path(a[1]);frame.unlink();frame.symlink_to(sentinel);return raw
        def consume(items, **kw):
            if isinstance(items[0]['image'],str):
                Path(items[0]['image']).read_bytes()
            return self.encode([{'image': b'synthetic'}])
        with contextlib.ExitStack() as stack:
            stack.enter_context(self.indexing(consume));stack.enter_context(patch.object(os,'open',opening));stack.enter_context(patch.object(Path,'read_bytes',reading));stack.enter_context(patch.object(Path,'replace',replacing))
            if publisher:stack.enter_context(patch.object(cm,'publish_image_jpeg',publishing))
            ing.index_image(self.row)
        self.assertEqual(opened,[])
    def test_unknown_cache_preserved(self):
        frame=self.data/'frames/image/image-v1.jpg';frame.parent.mkdir(parents=True)
        # Checking an existing regular file may advance its access time.
        fields = ('st_dev', 'st_ino', 'st_mode', 'st_nlink', 'st_uid', 'st_gid',
                  'st_size', 'st_mtime_ns', 'st_ctime_ns')
        def metadata():
            current = frame.lstat()
            return tuple(getattr(current, field) for field in fields)
        for kind in ('fifo','oversize','regular','symlink'):
            with self.subTest(kind=kind):
                sentinel=self.base/'sentinel';sentinel.write_bytes(b'untouched')
                if kind=='fifo':os.mkfifo(frame)
                elif kind=='symlink':frame.symlink_to(sentinel)
                elif kind=='oversize':
                    with frame.open('wb') as stream:stream.truncate(cm.MAX_JPEG+1)
                else:frame.write_bytes(b'unknown')
                before=metadata()
                try:
                    with self.indexing(self.encode),self.assertRaises(Exception):ing.index_image(self.row)
                    self.assertEqual(metadata(),before)
                    if kind == 'regular':
                        self.assertEqual(frame.read_bytes(), b'unknown')
                    self.assertEqual(sentinel.read_bytes(),b'untouched')
                finally:frame.unlink()
    def test_generated_oversize_refused_before_publication(self):
        with self.indexing(self.encode),patch('rag_worker.media_sources.image_jpeg',return_value=b'\xff\xd8'+b'x'*cm.MAX_JPEG+b'\xff\xd9'):
            with self.assertRaises(Exception):ing.index_image(self.row)
        self.assertEqual(list(self.data.iterdir()),[])

    def test_actual_local_remote_routes(self):
        import numpy as np
        import httpx
        from rag_worker import desktop_inference as di
        seen=[]
        class Model:
            def encode(self,items,**kw):
                assert isinstance(items[0]['image'],Image.Image);items[0]['image'].load();seen.append('local');return np.ones((len(items),768),dtype=np.float32)
        with patch.object(di,'destination',return_value={'provider':'local'}),patch.object(di,'require_packages'),patch.dict(di._loaded,{'embedding':Model()}),self.indexing(di.encode):ing.index_image(self.row)
        expected={'synthetic':'identity'}
        from rag_worker.media_sources import image_jpeg
        raw=image_jpeg(self.image.read_bytes(),max_edge=1536)
        def handler(request):
            payload=json.loads(request.content);self.assertEqual(base64.b64decode(payload['inputs'][0]['image']),raw);seen.append('remote');return httpx.Response(200,json={'identity':expected,'vectors':np.ones((1,768)).tolist()})
        @contextlib.contextmanager
        def client(value):
            with httpx.Client(transport=httpx.MockTransport(handler),base_url='http://synthetic') as c:yield c
        with patch.object(di,'destination',return_value={'provider':'remote'}),patch.object(di,'remote_client',client),patch.object(di,'compatible',return_value=expected),self.indexing(di.encode):ing.index_image(self.row)
        self.assertEqual(seen,['local','remote'])
