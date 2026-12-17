"""Synthetic checked-source provider contracts; no models or external requests."""
import contextlib
import io
import struct
import sys
import types
import unittest
import wave
from unittest.mock import patch
import test_checked_media as checked_tests
from rag_worker import checked_transcription as ct
from rag_worker import desktop_inference as di
from tests.engine_test_tools import bundled_tool, require_tool


class CheckedTranscriptionTests(checked_tests.CheckedMediaTests):
    def setUp(self):
        super().setUp()
        self.row=dict(id='audio', path=str(self.wav), sha256=self.bindings['audio'][0], duration=2, has_audio=1, has_video=0,media_kind='audio')
        self.enterContext(patch.object(ct, 'binding_for', lambda ident:self.bindings.get(ident)))
        self.enterContext(patch('rag_worker.source_bindings.binding_for',lambda ident:self.bindings.get(ident)))

    def test_real_pcm_adapter_and_source_change(self):
        seen=[]
        def decode(pcm):
            seen.append(pcm)
            return [dict(start=.25,end=.75,text='tone')]
        result=ct.transcribe(self.row,decode)
        self.assertEqual(result,[dict(start=.25,end=.75,text='tone')])
        self.assertEqual(len(seen[0]),32000*4)
        self.assertNotEqual(seen[0][:4],b'RIFF')
        def change(pcm):
            self.wav.write_bytes(b'changed')
            return []
        with self.assertRaises(Exception):ct.transcribe(self.row,change)

    def test_long_windows_overlap_offsets_and_invalid(self):
        row=dict(self.row,duration=225)
        calls=[]
        def waveform_at(handle,**kw):
            calls.append((handle,kw))
            return bytes(round(kw['duration']*16000)*4)
        def decode(pcm):
            if len(calls)==1:
                return [dict(start=110,end=112,text='overlap'),dict(start=1,end=2,text='first')]
            return [dict(start=5,end=7,text='overlap'),dict(start=100,end=101,text='last')]
        with patch('rag_worker.checked_media.waveform_at',waveform_at):
            result=ct.transcribe(row,decode)
        self.assertEqual([c['start'] for c in result],[1,110,205])
        self.assertEqual([c[1]['start'] for c in calls],[0,105])
        self.assertTrue(all(c[1]['duration']<=120 for c in calls))
        with self.assertRaises(Exception):ct.transcribe(self.row,lambda pcm:[dict(start=0,end=float('nan'),text='bad')])
        with self.assertRaises(Exception):ct.transcribe(self.row,lambda pcm:[],cancelled=lambda:True)

    def long_row(self):
        with wave.open(str(self.wav),'wb') as stream:
            stream.setparams((1,2,16000,0,'NONE','not compressed'));stream.writeframes(struct.pack('<h',1000)*16000*225)
        self.bind('audio',self.wav)
        return dict(self.row,sha256=self.bindings['audio'][0],duration=225)

    def test_source_is_hashed_once_each_side_and_before_each_remote_send(self):
        row=self.long_row()
        for remote,expected in [(False,2),(True,4)]:
            windows=[]
            with self.count_hashes() as calls:ct.transcribe(row,lambda pcm:windows.append(pcm) or [],remote=remote)
            self.assertEqual((len(windows),len(calls)),(2,expected))

    def test_change_during_a_long_transcription_is_refused(self):
        import os
        from rag_worker import checked_media as cm
        def forge():
            before=self.wav.stat()
            with self.wav.open('r+b') as stream:stream.seek(-1,2);stream.write(b'\x7f')
            os.utime(self.wav,ns=(before.st_atime_ns,before.st_mtime_ns))
        def append():
            with self.wav.open('ab') as stream:stream.write(b'changed')
        def replace():
            other=self.source/'other.wav';other.write_bytes(self.wav.read_bytes());other.replace(self.wav)
        # Windows decoded before the refusal: a forged time is only visible to the last whole read.
        for change,expected in [(append,1),(replace,1),(forge,2)]:
            with self.subTest(change=change.__name__):
                row=self.long_row();windows=[]
                def decode(pcm):
                    windows.append(pcm)
                    if len(windows)==1:change()
                    return []
                with self.assertRaises(ct.SourceRefused):ct.transcribe(row,decode)
                self.assertEqual(len(windows),expected)
        row=self.long_row();sent=[];real=cm.waveform_at
        def read(*args,**kwargs):forge();return real(*args,**kwargs)
        with patch.object(cm,'waveform_at',read),self.assertRaises(ct.SourceRefused):
            ct.transcribe(row,lambda pcm:sent.append(pcm) or [],remote=True)
        self.assertEqual(sent,[])

    def test_real_preprocess_generate_seam(self):
        # The fake exposes no filename transcribe method.
        import numpy as np
        seen=[]
        model=types.SimpleNamespace(preprocessor_config=types.SimpleNamespace(hop_length=160,sample_rate=16000))
        token=types.SimpleNamespace(start=.1,end=.2,text='word')
        def generate(mel,**kw):
            self.assertEqual(mel,'mel');self.assertIn('decoding_config',kw)
            return [types.SimpleNamespace(tokens=[token])]
        model.generate=generate
        def logmel(audio,config):
            seen.append(audio);self.assertEqual(config,model.preprocessor_config);return 'mel'
        mods={'mlx':types.ModuleType('mlx'),'mlx.core':types.SimpleNamespace(array=lambda a,**kw:a,float32='f32'),
              'parakeet_mlx':types.ModuleType('parakeet_mlx'),'parakeet_mlx.audio':types.SimpleNamespace(get_logmel=logmel),
              'parakeet_mlx.parakeet':types.SimpleNamespace(DecodingConfig=lambda:'config')}
        with patch.dict(sys.modules,mods),patch.object(di,'require_packages'),patch.dict(di._loaded,{'transcription':model}):
            result=di.local_checked_transcribe(self.row)
        self.assertEqual(result,[dict(start=.1,end=.2,text='word')])
        self.assertEqual(len(seen[0]),32000)
        self.assertTrue(np.any(seen[0]!=0))

    def test_remote_mock_transport_wav_consent_and_offsets(self):
        import httpx,base64
        expected=di.identity();posted=[]
        def handler(request):
            import json
            if request.method=='GET':return httpx.Response(200,json=dict(identity=expected,ready={'transcription':True}))
            payload=json.loads(request.content);posted.append(payload)
            with wave.open(io.BytesIO(base64.b64decode(payload['audio'])),'rb') as stream:
                self.assertEqual((stream.getnchannels(),stream.getframerate(),stream.getnframes()),(1,16000,32000))
            return httpx.Response(200,json=dict(identity=expected,cues=[dict(start=.5,end=1,text='remote')]))
        @contextlib.contextmanager
        def client(value):
            with httpx.Client(base_url='http://worker',transport=httpx.MockTransport(handler)) as c:yield c
        with patch.object(di,'destination',return_value={'provider':'worker'}),patch.object(di,'remote_client',client):
            self.assertEqual(di.transcribe(self.row)[0]['start'],.5)
        self.assertEqual(len(posted),1)
        self.assertNotIn(str(self.wav),str(posted))
        from rag_worker.desktop_config import DesktopError
        with patch.object(di,'config',return_value=dict(inference_mode='remote',remote_consent=False,remote_url='http://127.0.0.1:8876',remote_token='synthetic')),patch.object(di,'remote_client') as remote:
            with self.assertRaises(DesktopError):di.transcribe(self.row)
            remote.assert_not_called()

    def test_ingestion_cache_fresh_binding_and_silent_video(self):
        from rag_worker import ingestion as ing
        data=self.base/'data';(data/'transcripts').mkdir(parents=True)
        import json
        cache=data/'transcripts/audio.json'
        cache.write_text(json.dumps(dict(source_sha256=self.row['sha256'],engine='cached',cues=[])))
        with patch.object(ing,'DATA',data):
            self.assertEqual(ing.transcribe(self.row,[])['engine'],'cached')
            self.wav.write_bytes(b'changed')
            with self.assertRaises(Exception):ing.transcribe(self.row,[])
        row=dict(self.row,id='video',path=str(self.video),sha256=self.bindings['video'][0],has_audio=0,has_video=1)
        with patch.object(ing,'DATA',data):
            self.assertEqual(ing.transcribe(row,[])['cues'],[])

    def test_index_cancelled_before_publication(self):
        from rag_worker import ingestion as ing
        with self.assertRaises(ct.SourceRefused):
            ing.index_recording(self.row,dict(engine='Parakeet',cues=[]),cancelled=lambda:True)


class CheckedQueueTests(unittest.TestCase):
    from test_role_inference import RoleInferenceTests
    run_engine = RoleInferenceTests.run_engine

    def test_repaired_legacy_and_audible_silent_video_actual_queue(self):
        require_tool(self, 'bundled ffmpeg', bundled_tool('ffmpeg'))
        require_tool(self, 'bundled ffprobe', bundled_tool('ffprobe'))
        self.run_engine('''
            import wave, struct, hashlib, time, subprocess, numpy as np
            from unittest.mock import patch
            from types import SimpleNamespace
            from rag_worker.browse_locations import LocationRegistry
            from rag_worker.browse_registration import RegistrationOperations
            from rag_worker.desktop_jobs import run_processing
            from rag_worker import desktop_inference as di
            from tests.engine_test_tools import bundled_tool
            sources=DATA/'sources';sources.mkdir()
            wav=sources/'tone.wav'
            with wave.open(str(wav),'wb') as stream:
                stream.setparams((1,2,16000,0,'NONE','not compressed'));stream.writeframes(struct.pack('<h',1000)*32000)
            ff=str(bundled_tool('ffmpeg'))
            silent=sources/'silent.mp4'
            subprocess.run([ff,'-v','error','-f','rawvideo','-pix_fmt','rgb24','-s','64x48','-r','10','-i','pipe:0','-c:v','mpeg4',str(silent)],input=bytes([255,0,0])*64*48*20,check=True,timeout=20)
            subprocess.run([ff,'-v','error','-i',str(silent),'-i',str(wav),'-c:v','copy','-c:a','aac',str(sources/'audible.mp4')],check=True,timeout=20)
            sha=hashlib.sha256(wav.read_bytes()).hexdigest()
            with database() as db:
                db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,has_audio,media_kind,source_name) VALUES('legacy','Legacy',?,?,2,0,1,'audio','missing.wav')",(str(DATA/'missing.wav'),sha))
            registry=LocationRegistry()
            try:
                st=sources.stat(); lid=registry.grant(str(sources),str(st.st_dev),str(st.st_ino))['locationId']
                deadline=time.monotonic()+5
                while registry.state(lid)['discovery']!='complete':
                    assert time.monotonic()<deadline;time.sleep(.01)
                refs=[{k:item[k] for k in ('locationId','itemId','revision')} for item in registry.page(lid)['items']]
                ops=RegistrationOperations(registry,database=database,ffprobe=str(bundled_tool('ffprobe')))
                review=ops.review(refs); result=ops.confirm(review['operationId'],review['confirmation'])
                assert any(m['catalogueId']=='legacy' and m['action']=='repaired' for m in result['mapping']),result
                decoded=[]
                def tokens(model,pcm):
                    decoded.append(len(pcm));assert len(pcm)>0
                    return [SimpleNamespace(start=0.,end=1.,text='Synthetic speech')]
                updates=[]
                from rag_worker.ingestion import index_recording as real_index
                def trace_index(*a,**kw):
                    try:return real_index(*a,**kw)
                    except Exception:
                        import traceback;traceback.print_exc();raise
                with patch('rag_worker.ingestion.index_recording',trace_index),patch.object(di,'require_packages'),patch.dict(di._loaded,{'transcription':object()}),patch('rag_worker.checked_transcription.pcm_tokens',tokens),patch.object(di,'local_encode',side_effect=lambda inputs,*a,**kw:np.ones((len(inputs),768),dtype=np.float32)):
                    run_processing(lambda:False,lambda **kw:updates.append(kw))
                with database() as debug_db:
                    assert updates[-1]['state']=='idle', (updates,[dict(r) for r in debug_db.execute('SELECT * FROM recordings')])
                with database() as db:
                    rows=db.execute('SELECT * FROM recordings').fetchall()
                    assert len(rows)==3
                    assert all(r['status']=='indexed' for r in rows),[dict(r) for r in rows]
                    assert all(r['visual_complete']==1 for r in rows if r['has_video'])
                    assert db.execute("SELECT count(*) FROM passages WHERE recording_id='legacy'").fetchone()[0]>0
                assert len(decoded)==2,decoded
            finally:registry.close()
        ''')
