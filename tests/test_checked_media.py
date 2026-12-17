"""Real bundled media tools and ASGI stream lifecycle; synthetic originals only."""
import asyncio
import contextlib
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from tests.engine_test_tools import bundled_tool, require_tool
from rag_worker import checked_media as cm
from rag_worker.source_handles import RootBinding, SourceRefused

ROOT = Path(__file__).resolve().parents[1]

class CheckedMediaTests(unittest.TestCase):
    def setUp(self):
        ff = require_tool(self, 'bundled ffmpeg', bundled_tool('ffmpeg'))
        scratch = ROOT / '.build'
        scratch.mkdir(exist_ok=True)
        self.base = Path(tempfile.mkdtemp(prefix='checked-media-', dir=scratch))
        self.addCleanup(shutil.rmtree, self.base)
        self.source = self.base / 'source'
        self.source.mkdir()
        self.wav = self.source / 'tone.wav'
        self.video = self.source / 'clip.mp4'
        import wave, struct, math
        with wave.open(str(self.wav),'wb') as stream:
            stream.setparams((1,2,16000,0,'NONE','not compressed'))
            stream.writeframes(b''.join(struct.pack('<h',int(10000*math.sin(i*.17))) for i in range(32000)))
        subprocess.run([ff,'-nostdin','-v','error','-f','rawvideo','-pix_fmt','rgb24','-s','128x96','-r','10','-i','pipe:0','-c:v','mpeg4',str(self.video)],input=bytes([255,0,0])*128*96*10+bytes([0,255,0])*128*96*10,check=True,timeout=20,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE)
        self.bindings = {}
        for ident, path in [('audio',self.wav),('video',self.video)]:
            key=b'x'*32
            root=RootBinding(str(self.source),key)
            st=path.stat()
            value={'root':str(self.source),'key':key.hex(),'device':root.identity[0],'inode':root.identity[1],
                   'names':[path.name],'revision':root.revision(st),'ancestors':[]}
            root.close()
            self.bindings[ident]=(hashlib.sha256(path.read_bytes()).hexdigest(),value)
        self.patcher=patch.object(cm,'binding_for',lambda ident,**kw:self.bindings.get(ident))
        self.patcher.start()
        self.addCleanup(self.patcher.stop)

    def test_real_wav_and_mp4_fd_seek(self):
        wave=cm.waveform('audio',start=.5,duration=.25)
        self.assertEqual(len(wave),4000*4)
        jpeg=cm.frame_jpeg('video',1)
        from PIL import Image
        import io
        with Image.open(io.BytesIO(jpeg)) as image:
            self.assertEqual(image.format,'JPEG')
            red,green,blue=image.getpixel((10,10))
            self.assertGreater(green,red+100)
        self.assertLess(len(jpeg),cm.MAX_JPEG)

    def test_bounds_nested_input_and_cancel(self):
        for args in [{'duration':121},{'rate':96000},{'start':float('nan')}]:
            with self.assertRaises(SourceRefused): cm.waveform('audio',**args)
        with self.assertRaises(SourceRefused): cm.waveform('audio',cancelled=lambda:True)
        nested=self.source/'list.wav'
        nested.write_text('ffconcat version 1.0\nfile '+str(self.wav)+'\n')
        digest,value=self.bindings['audio']; value=dict(value,names=['list.wav'])
        root=RootBinding(str(self.source),bytes.fromhex(value['key']))
        value['revision']=root.revision(nested.stat());root.close()
        self.bindings['nested']=(hashlib.sha256(nested.read_bytes()).hexdigest(),value)
        with self.assertRaises(SourceRefused):cm.waveform('nested',duration=1)

    def test_changed_symlink_fifo_no_sentinel_read(self):
        from rag_worker import source_handles as sh
        sentinel=self.base/'sentinel';sentinel.write_bytes(b'outside')
        inode=sentinel.stat().st_ino
        real=sh._pread
        reads=[]
        def read(fd,*args):
            reads.append(os.fstat(fd).st_ino);return real(fd,*args)
        self.wav.unlink();self.wav.symlink_to(sentinel)
        with patch.object(sh,'_pread',read):
            with self.assertRaises(SourceRefused):cm.waveform('audio')
        self.assertNotIn(inode,reads)
        self.wav.unlink();os.mkfifo(self.wav)
        with self.assertRaises(SourceRefused):cm.waveform('audio')

    def test_timeout_overflow_and_running_cancel(self):
        with cm.open_canonical('audio') as h:
            with self.assertRaises(SourceRefused):cm._decode(h,['-f','f32le','pipe:1'],1)
            with self.assertRaises(SourceRefused):cm._decode(h,['-f','f32le','pipe:1'],1000000,timeout=0)
            calls=[]
            def cancel():
                calls.append(1);return len(calls)>1
            with self.assertRaises(SourceRefused):cm._decode(h,['-f','f32le','pipe:1'],1000000,cancelled=cancel)

    def test_real_http_ranges_and_exact_identity(self):
        from fastapi import FastAPI,Request
        from fastapi.testclient import TestClient
        from rag_worker.checked_playback import CheckedPlayback
        app=FastAPI()
        @app.get('/api/media/{ident}')
        def get(ident:str,request:Request):
            return CheckedPlayback(ident,'audio/wav',request.headers.get('range'))
        with TestClient(app) as client:
            data=self.wav.read_bytes()
            for header,expected in [('bytes=10-29',data[10:30]),('bytes=-20',data[-20:]),('bytes=10-',data[10:])]:
                response=client.get('/api/media/audio',headers={'Range':header})
                self.assertEqual(response.status_code,206);self.assertEqual(response.content,expected)
                self.assertEqual(int(response.headers['content-length']),len(expected))
            self.assertEqual(client.get('/api/media/audio',headers={'Range':'bytes=999999-'}).status_code,416)
            self.assertEqual(client.get('/api/media/obsolete').status_code,409)
            self.assertEqual(client.get('/api/media/audio').content,data)

    def test_unrelated_request_answers_while_a_range_is_being_checked(self):
        import threading, time
        import anyio
        import httpx
        from fastapi import FastAPI,Request
        from rag_worker.checked_playback import CheckedPlayback
        from rag_worker import source_handles as sh
        app=FastAPI()
        @app.get('/api/media/{ident}')
        def get(ident:str,request:Request):
            return CheckedPlayback(ident,'audio/wav',request.headers.get('range'))
        @app.get('/small')
        def small():return {}
        # Every read of the source waits here, as a read of a very large file would.
        reading,release=threading.Event(),threading.Event();real=sh._pread;lock=threading.Lock();now=[0];most=[0]
        def read(*args):
            with lock:now[0]+=1;most[0]=max(most[0],now[0])
            reading.set();release.wait(2);release.set()
            with lock:now[0]-=1
            return real(*args)
        async def run():
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app),base_url='http://test') as client:
                answers=[]
                async def play():answers.append(await client.get('/api/media/audio',headers={'Range':'bytes=10-29'}))
                began=time.monotonic()
                async with anyio.create_task_group() as group:
                    for _ in range(4):group.start_soon(play)
                    while not reading.is_set():await asyncio.sleep(.01)
                    self.assertEqual((await client.get('/small')).status_code,200)
                    waited=time.monotonic()-began
                    await asyncio.sleep(.1);release.set()
                return waited,answers
        with patch.object(sh,'_pread',read):waited,answers=asyncio.run(run())
        self.assertLess(waited,1)
        self.assertEqual([(a.status_code,a.content) for a in answers],[(206,self.wav.read_bytes()[10:30])]*4)
        self.assertLessEqual(most[0],2)

    def test_playback_refuses_a_swapped_or_changed_source(self):
        from fastapi import FastAPI,Request
        from fastapi.testclient import TestClient
        from rag_worker.checked_playback import CheckedPlayback
        from rag_worker import source_handles as sh
        app=FastAPI()
        @app.get('/api/media/{ident}')
        def get(ident:str,request:Request):
            return CheckedPlayback(ident,'audio/wav',request.headers.get('range'))
        data=self.wav.read_bytes();before=self.wav.stat();size=len(data);real=sh._pread
        with TestClient(app) as client:
            def ask():return client.get('/api/media/audio',headers={'Range':'bytes=0-'})
            self.assertEqual(ask().status_code,206)
            # The source grows once its checksum has passed: the stream stops instead of carrying on.
            def grow(fd,length,offset):
                block=real(fd,length,offset)
                if length<sh.CHUNK_BYTES:
                    with self.wav.open('ab') as stream:stream.write(b'changed')
                return block
            with patch.object(sh,'_pread',grow),self.assertRaises(SourceRefused):ask()
            # Edited in place with its size and time put back: only the checksum can tell.
            self.wav.write_bytes(data[:-1]+bytes([data[-1]^1]));os.utime(self.wav,ns=(before.st_atime_ns,before.st_mtime_ns))
            self.assertEqual((self.wav.stat().st_size,self.wav.stat().st_ino),(size,before.st_ino))
            self.assertEqual(ask().status_code,409)
            self.wav.unlink();self.wav.write_bytes(data)
            self.assertEqual(ask().status_code,409)

    def test_disconnect_closes_checked_handle(self):
        from rag_worker.checked_playback import CheckedPlayback
        from rag_worker import source_handles as sh
        closed=[];real=sh.SourceHandle.close
        def close(handle):
            closed.append(handle.fileno());return real(handle)
        async def run():
            sent=asyncio.Event()
            async def send(message):
                if message['type']=='http.response.body':sent.set();await asyncio.sleep(.01)
            async def receive():
                await sent.wait();return {'type':'http.disconnect'}
            await CheckedPlayback('audio','audio/wav')({'type':'http','asgi':{'spec_version':'2.0'}},receive,send)
        with patch.object(sh.SourceHandle,'close',close):asyncio.run(run())
        self.assertEqual(len(closed),1)
        with self.assertRaises(OSError):os.fstat(closed[0])

    def test_owned_frame_publication_and_symlink_refusal(self):
        from rag_worker import storage
        data=self.base/'data';directory=data/'frames/video';directory.mkdir(parents=True)
        frame=directory/'one.jpg'
        with patch.object(storage,'DATA',data):
            self.assertTrue(cm.extract_frame({'id':'video'},1,frame))
            self.assertTrue(cm.extract_frame({'id':'video'},1,frame))
            sentinel=self.base/'victim';sentinel.write_bytes(b'untouched')
            other=directory/'two.jpg';other.symlink_to(sentinel)
            with self.assertRaises((OSError,SourceRefused)):cm.extract_frame({'id':'video'},1,other)
            self.assertEqual(sentinel.read_bytes(),b'untouched')
            with self.assertRaises(SourceRefused):cm.extract_frame({'id':'video'},1,self.base/'outside.jpg')

    def test_actual_api_route_uses_canonical_binding(self):
        import sys
        with patch.dict(os.environ,{'SESSION_SEARCH_DESKTOP':'0'}):
            from rag_worker import api
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from rag_worker import source_bindings
        @contextlib.contextmanager
        def database():
            db=sqlite3.connect(':memory:');db.row_factory=sqlite3.Row
            db.execute('CREATE TABLE recordings(id,path,sha256,media_kind,mime_type)')
            db.execute('INSERT INTO recordings VALUES(?,?,?,?,?)',('audio','/unusable-display-path',self.bindings['audio'][0],'audio','audio/wav'))
            try:yield db
            finally:db.close()
        app=FastAPI();app.get('/api/media/{recording_id}')(api.media)
        with patch.object(api,'database',database),patch.object(source_bindings,'binding_for',lambda ident,**kw:self.bindings.get(ident)),TestClient(app) as client:
            response=client.get('/api/media/audio',headers={'Range':'bytes=0-9'})
            self.assertEqual(response.status_code,206);self.assertEqual(response.content,self.wav.read_bytes()[:10])

    def test_ancestor_swap_and_leaf_replacement_never_reads_sentinel(self):
        from rag_worker import source_handles as sh
        sentinel=self.base/'outside';sentinel.mkdir();(sentinel/'tone.wav').write_bytes(self.wav.read_bytes())
        inode=(sentinel/'tone.wav').stat().st_ino
        opened=[];read=[];realopen=sh._openat;realread=sh._pread
        def op(*args,**kwargs):
            fd=realopen(*args,**kwargs);opened.append(os.fstat(fd).st_ino);return fd
        def rd(fd,*args):read.append(os.fstat(fd).st_ino);return realread(fd,*args)
        self.source.rename(self.base/'retained');self.source.symlink_to(sentinel,target_is_directory=True)
        with patch.object(sh,'_openat',op),patch.object(sh,'_pread',rd):
            with self.assertRaises(SourceRefused):cm.waveform('audio')
        self.assertNotIn(inode,opened);self.assertNotIn(inode,read)

    def test_source_change_after_process_refused_and_child_reaped(self):
        real=cm._decode;children=[];popen=subprocess.Popen
        def spawn(*args,**kwargs):
            child=popen(*args,**kwargs);children.append(child);return child
        def change(*args,**kwargs):
            result=real(*args,**kwargs)
            with self.wav.open('ab') as stream:stream.write(b'changed')
            return result
        with patch.object(cm.subprocess,'Popen',spawn),patch.object(cm,'_decode',change):
            with self.assertRaises(SourceRefused):cm.waveform('audio',duration=.1)
        self.assertEqual(len(children),1);self.assertIsNotNone(children[0].poll())
        with self.assertRaises(ProcessLookupError):os.killpg(children[0].pid,0)

    def test_running_timeout_and_cancel_reap_process_group(self):
        children=[];real=subprocess.Popen
        def spawn(*args,**kwargs):
            child=real(*args,**kwargs);children.append(child);return child
        with cm.open_canonical('audio') as handle,patch.object(cm.subprocess,'Popen',spawn):
            for options in [{'timeout':0},{'cancelled':lambda:bool(children)}]:
                # A fresh preflight must admit the child before cancellation.
                if 'cancelled' in options:
                    calls=[]
                    def cancel():calls.append(1);return len(calls)>1
                    options={'cancelled':cancel}
                with self.assertRaises(SourceRefused):cm._decode(handle,['-f','f32le','pipe:1'],1000000,**options)
        self.assertEqual(len(children),2)
        for child in children:
            self.assertIsNotNone(child.poll())
            with self.assertRaises(ProcessLookupError):os.killpg(child.pid,0)

    def test_frame_cancel_change_and_output_ancestor_refuse(self):
        from rag_worker import storage
        data=self.base/'data';directory=data/'frames/video';directory.mkdir(parents=True)
        target=directory/'one.jpg'
        with patch.object(storage,'DATA',data):
            with self.assertRaises(SourceRefused):cm.extract_frame({'id':'video'},1,target,cancelled=lambda:True)
            self.assertFalse(target.exists())
            outside=self.base/'derived-sentinel';outside.mkdir()
            directory.rmdir();directory.symlink_to(outside,target_is_directory=True)
            with self.assertRaises(SourceRefused):cm.extract_frame({'id':'video'},1,target)
            self.assertEqual(list(outside.iterdir()),[])
            directory.unlink();directory.mkdir()
            with patch.object(cm.os,'listdir',return_value=['x']*4096):
                with self.assertRaises(SourceRefused):cm.extract_frame({'id':'video'},1,target)
            self.assertFalse(target.exists())
            real=cm._decode
            def change(*args,**kwargs):
                result=real(*args,**kwargs)
                with self.video.open('ab') as stream:stream.write(b'changed')
                return result
            with patch.object(cm,'_decode',change):
                with self.assertRaises(SourceRefused):cm.extract_frame({'id':'video'},1,target)
            self.assertFalse(target.exists())
