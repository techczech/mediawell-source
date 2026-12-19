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

    def bind(self,ident,path):
        key=b'x'*32;root=RootBinding(str(self.source),key);st=path.stat()
        value={'root':str(self.source),'key':key.hex(),'device':root.identity[0],'inode':root.identity[1],
               'names':[path.name],'revision':root.revision(st),'ancestors':[]}
        root.close()
        self.bindings[ident]=(hashlib.sha256(path.read_bytes()).hexdigest(),value)

    @contextlib.contextmanager
    def count_hashes(self):
        from rag_worker import source_handles as sh
        calls=[];real=sh.SourceHandle.sha256
        def sha256(handle,*args,**kwargs):
            calls.append(handle);return real(handle,*args,**kwargs)
        with patch.object(sh.SourceHandle,'sha256',sha256):yield calls

    def test_frame_hashes_source_before_decoding_before_writing_and_before_returning(self):
        from rag_worker import storage
        data=self.base/'data';directory=data/'frames/video';directory.mkdir(parents=True)
        target=directory/'one.jpg'
        with patch.object(storage,'DATA',data):
            with self.count_hashes() as calls:cm.extract_frame({'id':'video'},1,target)
            self.assertEqual(len(calls),3)
            # Same size and time, different bytes: only reading the source can see it.
            before=self.video.stat();real=cm._decode
            def change(*args,**kwargs):
                result=real(*args,**kwargs)
                with self.video.open('r+b') as stream:stream.seek(-1,2);last=stream.read(1);stream.seek(-1,2);stream.write(bytes([last[0]^1]))
                os.utime(self.video,ns=(before.st_atime_ns,before.st_mtime_ns))
                return result
            other=directory/'two.jpg'
            with patch.object(cm,'_decode',change),self.assertRaises(SourceRefused):cm.extract_frame({'id':'video'},1,other)
            self.assertFalse(other.exists())

    def test_bounds_nested_input_and_cancel(self):
        for args in [{'duration':121},{'rate':96000},{'start':float('nan')},{'start':True}]:
            with self.assertRaises(SourceRefused): cm.waveform('audio',**args)
        with self.assertRaises(SourceRefused): cm.waveform('audio',cancelled=lambda:True)
        with cm.open_canonical('video') as handle,self.assertRaises(SourceRefused):cm.frame_at(handle,True)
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

    def test_disconnect_during_open_stops_the_checksum_and_closes_the_source(self):
        import threading
        from rag_worker.checked_playback import CheckedPlayback
        from rag_worker import source_handles as sh

        reads, sent = [], []
        release = threading.Event()
        real = sh._pread

        async def run():
            loop = asyncio.get_running_loop()
            reading = asyncio.Event()

            def read(fd, length, offset):
                reads.append((fd, offset))
                if len(reads) == 1:
                    loop.call_soon_threadsafe(reading.set)
                    release.wait(2)
                return real(fd, length, offset)

            async def receive():
                await reading.wait()
                loop.call_soon(release.set)
                return {'type': 'http.disconnect'}

            async def send(message):
                sent.append(message)

            with patch.object(sh, '_pread', read):
                await CheckedPlayback('audio', 'audio/wav', 'bytes=10-29')(
                    {'type': 'http', 'asgi': {'spec_version': '2.0'}}, receive, send)

        asyncio.run(run())
        # Even the read for EOF would mean the hash carried on after the disconnect.
        self.assertEqual([offset for _, offset in reads], [0])
        self.assertEqual([message['status'] for message in sent if 'status' in message], [499])
        self.assertFalse(any(message.get('body') for message in sent))
        with self.assertRaises(OSError):
            os.fstat(reads[0][0])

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


class LateCutTests(unittest.TestCase):
    setUp=CheckedMediaTests.setUp
    bind=CheckedMediaTests.bind

    def test_late_cuts_jump_ahead_and_match_a_decode_from_the_start(self):
        import array, random, wave
        ff=str(bundled_tool('ffmpeg'));rate=44100;seconds=18
        tone=self.source/'noise.wav';noise=random.Random(1)   # noise aligns at one shift only; a tone repeats
        with wave.open(str(tone),'wb') as stream:
            stream.setparams((1,2,rate,0,'NONE','not compressed'))
            stream.writeframes(b''.join(noise.randrange(-9000,9000).to_bytes(2,'little',signed=True)*9 for _ in range(rate*seconds//9)))
        pictures=b''.join(bytes((n*5%256,n*11%256,n*17%256))*(64*48) for n in range(25*seconds))
        aac=['-c:a','aac','-aac_pns','0']   # substituted noise is random in the decoder, so it never compares equal
        picture_first=['-map','1:v','-map','0:a',*aac];sound_first=['-map','0:a','-map','1:v',*aac]
        # Name, when the video starts, options. ffmpeg jumps by the video: when that starts late, a jump
        # to anything before it lands past the sound, so those cuts must decode from the start.
        for name,late,options in [
                ('long.mp4',0,picture_first),
                ('split.mp4',0,[*picture_first,'-movflags','frag_keyframe+empty_moov']),
                ('long.avi',0,['-map','1:v','-map','0:a','-c:a','pcm_s16le']),
                ('late-sound-first.mp4',5,sound_first),('late-picture-first.mp4',5,picture_first),
                ('late-sound-first.mkv',5,sound_first),('late-picture-first.mkv',5,picture_first),
                ('shifted.mkv',5,[*picture_first,'-output_ts_offset','7.3']),
                ('negative.mp4',-.5,[*picture_first,'-avoid_negative_ts','disabled']),
                ('variable.mp4',0,[*picture_first,'-vf',"select='not(mod(n,7))+lt(mod(n,50),9)'",'-fps_mode','vfr'])]:
            path=self.source/name
            subprocess.run([ff,'-nostdin','-v','error','-i',str(tone),'-f','rawvideo','-pix_fmt','rgb24','-s','64x48','-framerate','25','-itsoffset',str(late),'-i','pipe:0',
                '-c:v','mpeg4','-g','50','-bf','2',*options,str(path)],input=pictures,check=True,timeout=20,
                stdout=subprocess.DEVNULL,stderr=subprocess.PIPE)
            self.bind(name,path)
            real=subprocess.Popen;argv=[]
            def spawn(args,**kwargs):
                if 'framecrc' not in args:argv.append(args)   # leaves out the check of where a jump lands
                return real(args,**kwargs)
            with cm.open_canonical(name) as handle:
                for at in (0,.5,1.02,2,3.5,7.123,15.04):
                    with self.subTest(name=name,at=at):
                        sound=cm._decode(handle,['-ss',str(at),'-t','2','-map','0:a:0','-vn','-ac','1','-ar','16000',
                            '-f','f32le','pipe:1'],200000)
                        picture=cm._decode(handle,['-ss',str(at),'-map','0:v:0','-an','-frames:v','1','-vf',
                            'scale=768:432:force_original_aspect_ratio=decrease','-threads','1','-c:v','mjpeg','-q:v','4',
                            '-f','image2pipe','pipe:1'],cm.MAX_JPEG)
                        argv.clear()
                        with patch.object(cm.subprocess,'Popen',spawn):
                            cut=cm.waveform_at(handle,start=at,duration=2)
                            frame=cm.frame_at(handle,at)
                        self.assertEqual(frame,picture)
                        jumps=['-ss' in args[:args.index('-i')] for args in argv]
                        safe=at>=(7 if late==5 else 2)
                        self.assertEqual(jumps,[safe and name!='long.avi',safe])
                        want,got=array.array('f',sound)[:32000],array.array('f',cut)
                        if name=='split.mp4' or name.endswith('.mkv'):   # rounded timestamps: within 1 ms, never a lost packet
                            self.assertLessEqual(abs(len(want)-len(got)),16)
                            def error(shift):return sum((want[i]-got[i+shift])**2 for i in range(4000,12000))
                            self.assertLessEqual(abs(min(range(-400,401,4),key=error)),16)
                        else:
                            self.assertEqual(len(want),len(got))
                            self.assertLess(max(abs(a-b) for a,b in zip(want,got)),1e-3)
