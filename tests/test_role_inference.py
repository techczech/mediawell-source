"""Role isolation and provider contracts; synthetic content only."""
import unittest
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import textwrap


class RoleInferenceTests(unittest.TestCase):
    def run_engine(self, body, *, timeout=40):
        root = Path(__file__).resolve().parents[1]
        with tempfile.TemporaryDirectory(prefix='role-inference-', dir=root / '.build') as directory:
            env = os.environ.copy()
            env.update(SESSION_SEARCH_DESKTOP='1', SESSION_SEARCH_DATA=directory,
                       SESSION_SEARCH_PORT='19876', SESSION_SEARCH_TOKEN='synthetic-launch-token',
                       HF_HOME=str(Path(directory) / 'models'), PYTHONPATH=str(root))
            script = 'from pathlib import Path\nfrom rag_worker.storage import DATA, initialise, database\ninitialise()\n' + textwrap.dedent(body)
            result = subprocess.run([sys.executable, '-c', script], cwd=root, env=env,
                                    text=True, capture_output=True, timeout=timeout)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_roles_dispatch_independently_and_probe_does_not_need_transfer_consent(self):
        self.run_engine('''
            from unittest.mock import patch
            import httpx, numpy as np
            from rag_worker.desktop_config import save_settings
            from rag_worker.desktop_inference import encode, generate, test_connection
            from rag_worker.desktop_models import identity
            value=dict(inference_mode='local',remote_url='http://127.0.0.1:8876',remote_token='synthetic',remote_consent=False,
                embedding_route='local',transcription_route='local',generation_route='worker',generation_consent=True)
            save_settings(value)
            calls=[]
            def handle(request):
                calls.append(request)
                if request.url.path.endswith('identity'):
                    # Missing ASR/embedding must not prevent generation.
                    return httpx.Response(200,json={'identity':identity(),'ready':{'generation':True}})
                return httpx.Response(200,json={'identity':identity(),'text':'Synthetic [1]','truncated':False})
            real=httpx.Client
            with patch('rag_worker.desktop_inference.httpx.Client',side_effect=lambda **kw:real(**kw,transport=httpx.MockTransport(handle))), patch('rag_worker.desktop_inference.local_encode',return_value=np.ones((1,768))) as local:
                assert encode(['Synthetic']).shape==(1,768)
                assert not calls
                assert generate([{'role':'user','content':'Synthetic'}],[])['text']=='Synthetic [1]'
                assert local.call_count==1
                assert len(calls)==2
                assert all(r.headers['authorization']=='Bearer synthetic' for r in calls)
                value['generation_consent']=False
                assert test_connection(value,roles=['generation'])['ok']
                save_settings(value)
                before=len(calls)
                try: generate([{'role':'user','content':'Private'}],[]); raise AssertionError('Missing consent accepted')
                except Exception as e: assert 'consent' in str(e).lower()
                assert len(calls)==before
        ''')

    def test_ollama_metadata_pin_vision_refusal_and_bounded_generation(self):
        self.run_engine('''
            import json, httpx
            from unittest.mock import patch
            from rag_worker.desktop_config import save_settings, DesktopError
            from rag_worker.desktop_inference import generate, test_connection
            value=dict(inference_mode='local',remote_url='',remote_token='',remote_consent=False,
                generation_route='ollama',ollama_url='http://127.0.0.1:11434',ollama_model='synthetic:latest',
                ollama_digest='a'*64,generation_consent=True)
            save_settings(value)
            requests=[]
            caps=['completion']
            def handler(request):
                requests.append(request)
                if request.url.path=='/api/tags': return httpx.Response(200,json={'models':[{'name':'synthetic:latest','digest':'a'*64,'size':100}]})
                if request.url.path=='/api/show': return httpx.Response(200,json={'capabilities':caps,'model_info':{'general.architecture':'test','test.context_length':32768}})
                body=json.loads(request.content)
                assert body['stream'] is False and body['truncate'] is False and body['shift'] is False
                assert body['options']['num_predict']==1800
                return httpx.Response(200,json={'model':'synthetic:latest','message':{'role':'assistant','content':'Synthetic answer'},'done':True,'done_reason':'stop','prompt_eval_count':10,'eval_count':3})
            real=httpx.Client
            with patch('rag_worker.desktop_inference.httpx.Client',side_effect=lambda **kw:real(**kw,transport=httpx.MockTransport(handler))):
                result=test_connection(value,roles=['generation'])
                assert result['ok'] and result['roles']['generation']['capabilities']==['generation']
                assert generate([{'role':'user','content':'Synthetic'}],[])['model']=='synthetic:latest'
                image=DATA/'frame.jpg'; image.write_bytes(b'synthetic')
                try: generate([{'role':'user','content':'Synthetic'}],[str(image)]); raise AssertionError('Dropped image')
                except DesktopError as e: assert 'vision' in str(e).lower()
                assert len([r for r in requests if r.url.path=='/api/chat'])==1
                value['ollama_digest']='b'*64; save_settings(value)
                try: generate([{'role':'user','content':'Synthetic'}],[]); raise AssertionError('Changed model accepted')
                except DesktopError as e: assert 'identity' in str(e).lower()
        ''')

    def test_incompatible_index_requires_explicit_reindex_and_recovers(self):
        self.run_engine('''
            import json, hashlib, numpy as np
            from PIL import Image
            from unittest.mock import patch
            from rag_worker.desktop_import import import_sources
            from rag_worker.desktop_jobs import run_processing
            from rag_worker.embedding_space import embedding_identity, request_reindex, index_status
            from rag_worker.embeddings import search_result
            from rag_worker.desktop_config import DesktopError
            source=DATA/'synthetic.png'; Image.new('RGB',(8,8),'blue').save(source)
            import_sources([str(source)])
            def vectors(inputs,*a,**kw): return np.ones((len(inputs),768),dtype=np.float32)
            with patch('rag_worker.desktop_inference.local_encode',side_effect=vectors):
                run_processing(lambda:False,lambda **kw:None)
                with database() as db:
                    ids=[r[0] for r in db.execute('SELECT id FROM passages')]
                    bad=embedding_identity() | {'revision':'different'}
                    db.execute("UPDATE metadata SET value=? WHERE key='embedding-space'",(json.dumps(bad),))
                assert index_status()['compatible'] is False
                try: search_result('Synthetic'); raise AssertionError('Incompatible search accepted')
                except DesktopError as e: assert 'reindex' in str(e).lower()
                request_reindex()
                with database() as db:
                    assert db.execute("SELECT status FROM recordings").fetchone()[0]=='pending'
                    assert [r[0] for r in db.execute('SELECT id FROM passages')]==ids
                with patch('rag_worker.desktop_inference.local_encode',side_effect=RuntimeError('Synthetic failure')):
                    run_processing(lambda:False,lambda **kw:None)
                assert not search_result('Synthetic')['hits']
                initialise()
                run_processing(lambda:False,lambda **kw:None)
                assert index_status()['compatible']
                assert len(search_result('Synthetic')['hits'])==1
                with database() as db: assert [r[0] for r in db.execute('SELECT id FROM passages')]==ids
        ''')

    def test_reindex_blocks_inflight_index_writes_and_reports_coverage(self):
        self.run_engine('''
            import numpy as np
            from PIL import Image
            from unittest.mock import patch
            from rag_worker.desktop_import import import_sources
            from rag_worker.desktop_jobs import run_processing
            from rag_worker.embedding_space import request_reindex
            from rag_worker.media_catalogue import coverage
            source=DATA/'image.png'; Image.new('RGB',(8,8),'red').save(source)
            import_sources([str(source)])
            def encode(inputs,*args,**kw):
                request_reindex()
                return np.ones((len(inputs),768),dtype=np.float32)
            with patch('rag_worker.desktop_inference.local_encode',side_effect=encode):
                run_processing(lambda:False,lambda **kw:None)
            assert coverage()['searchable']==0, 'Stale in-flight vectors committed after a rebuild request'
        ''')

    def test_raw_route_changes_revoke_old_transfer_authority(self):
        self.run_engine('''
            from rag_worker.desktop_config import save_settings,candidate_settings
            save_settings(dict(inference_mode='local',remote_url='http://127.0.0.1:8876',remote_token='synthetic',remote_consent=True,
                generation_route='worker',generation_consent=True))
            # An old role consent must not survive recipient changes even on standalone paths.
            changed=candidate_settings({'remote_url':'http://127.0.0.1:8877','remote_token':'new-synthetic'})
            assert not changed['generation_consent']
        ''')

    def test_api_exposes_capability_refusals_and_hides_incompatible_coverage(self):
        self.run_engine('''
            import json, numpy as np
            from unittest.mock import patch
            from fastapi.testclient import TestClient
            from rag_worker.api import app
            from rag_worker.desktop_config import DesktopError
            from rag_worker.embedding_space import embedding_identity
            with database() as db:
                db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,has_audio,status,source_name,index_version) VALUES('r','Synthetic','/synthetic','hash',1,0,1,'indexed','x.wav',3)")
                db.execute("INSERT INTO passages VALUES('p','r',0,1,'Synthetic',NULL,?,NULL)",(np.ones(768,dtype=np.float32).tobytes(),))
                db.execute("INSERT OR REPLACE INTO metadata VALUES('embedding-space',?)",(json.dumps(embedding_identity() | {'revision':'different'}),))
            client=TestClient(app,headers={'Authorization':'Bearer synthetic-launch-token'},base_url='http://127.0.0.1:19876')
            assert client.get('/api/status').json()['coverage']['searchable']==0
            refused=client.post('/api/search',json={'query':'Synthetic'})
            assert refused.status_code==409 and 'reindex' in refused.json()['detail'].lower()
            with patch('rag_worker.answers.answer',side_effect=DesktopError('The selected Ollama model has no vision capability. Choose a vision model.')):
                refused=client.post('/api/ask',json={'query':'Synthetic'})
                assert refused.status_code==409 and 'vision' in refused.json()['detail']
        ''')

    def test_real_ollama_server_metadata_auth_and_declared_image_transfer(self):
        self.run_engine('''
            import base64,json,threading
            from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
            from PIL import Image
            from rag_worker.desktop_config import save_settings,DesktopError
            from rag_worker.desktop_inference import generate,test_connection
            captured=[]
            class Handler(BaseHTTPRequestHandler):
                def log_message(self,*args): pass
                def do_GET(self): self.reply()
                def do_POST(self): self.reply()
                def reply(self):
                    raw=self.rfile.read(int(self.headers.get('Content-Length','0')))
                    captured.append((self.path,self.headers.get('Authorization'),json.loads(raw) if raw else None))
                    if self.path=='/api/tags': payload={'models':[{'name':'synthetic:latest','digest':'a'*64,'size':100}]}
                    elif self.path=='/api/show': payload={'capabilities':['completion','vision'],'model_info':{'general.architecture':'test','test.context_length':32768}}
                    else: payload={'model':'synthetic:latest','message':{'role':'assistant','content':'Synthetic [1]'},'done':True,'done_reason':'length','prompt_eval_count':40,'eval_count':1800}
                    raw=json.dumps(payload).encode(); self.send_response(200); self.send_header('Content-Length',str(len(raw))); self.end_headers(); self.wfile.write(raw)
            server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
            thread=threading.Thread(target=server.serve_forever,daemon=True); thread.start()
            try:
                value=dict(inference_mode='local',remote_url='',remote_token='',remote_consent=False,generation_route='ollama',ollama_url='http://127.0.0.1:'+str(server.server_port),ollama_model='synthetic:latest',ollama_digest='a'*64,ollama_token='synthetic-server-key',generation_consent=False)
                save_settings(value)
                assert test_connection(value,roles=['generation'])['ok']
                assert all(path in {'/api/tags','/api/show'} for path,_,_ in captured)
                try: generate([{'role':'user','content':'Synthetic evidence'}],[]); raise AssertionError('No consent accepted')
                except DesktopError: pass
                assert all(path!='/api/chat' for path,_,_ in captured)
                value['generation_consent']=True; save_settings(value)
                image=DATA/'normalised.jpg'; Image.new('RGB',(8,8),'blue').save(image)
                reply=generate([{'role':'system','content':'Synthetic instruction'},{'role':'user','content':'Synthetic evidence'}],[str(image)])
                assert reply['truncated'] and reply['model_identity']=='a'*64
                chat=[body for path,_,body in captured if path=='/api/chat'][0]
                assert base64.b64decode(chat['messages'][-1]['images'][0])==image.read_bytes()
                assert chat['messages'][-1]['content']=='Synthetic evidence'
                assert all(auth=='Bearer synthetic-server-key' for _,auth,_ in captured)
            finally:
                server.shutdown(); server.server_close(); thread.join()
        ''')

    def test_ollama_refuses_cloud_redirect_malformed_wrong_model_and_limits_without_fallback(self):
        self.run_engine('''
            import httpx
            from unittest.mock import patch
            from rag_worker.desktop_config import save_settings,DesktopError
            from rag_worker.desktop_inference import generate
            value=dict(inference_mode='local',remote_url='',remote_token='',remote_consent=False,generation_route='ollama',ollama_url='http://127.0.0.1:11434',ollama_model='synthetic:latest',ollama_digest='a'*64,generation_consent=True)
            save_settings(value)
            real=httpx.Client
            for fault in ['redirect','bad-json','oversized','not-installed','cloud','no-completion','bad-context','wrong-model','incomplete','empty','over-output','over-context','bad-reason','timeout']:
                paths=[]
                def handler(request):
                    path=request.url.path; paths.append(path)
                    if fault=='timeout': raise httpx.ReadTimeout('synthetic-server-secret')
                    if fault=='redirect': return httpx.Response(307,headers={'Location':'http://127.0.0.1:9999/stolen'})
                    if fault=='bad-json': return httpx.Response(200,content=b'synthetic-server-secret')
                    if fault=='oversized': return httpx.Response(200,content=b'x'*(1024*1024+1))
                    if path=='/api/tags': return httpx.Response(200,json={'models':[] if fault=='not-installed' else [{'name':'synthetic:latest','digest':'a'*64,'size':100}]})
                    if path=='/api/show':
                        body={'capabilities':['completion'],'model_info':{'general.architecture':'test','test.context_length':32768}}
                        if fault=='cloud': body['remote_host']='https://cloud.example'
                        if fault=='no-completion': body['capabilities']=['embedding']
                        if fault=='bad-context': body['model_info']['test.context_length']='many'
                        return httpx.Response(200,json=body)
                    body={'model':'synthetic:latest','message':{'role':'assistant','content':'Synthetic'},'done':True,'done_reason':'stop','prompt_eval_count':20,'eval_count':5}
                    if fault=='wrong-model': body['model']='other:latest'
                    if fault=='incomplete': body['done']=False
                    if fault=='empty': body['message']['content']=''
                    if fault=='over-output': body['eval_count']=1801
                    if fault=='over-context': body['prompt_eval_count']=32768
                    if fault=='bad-reason': body['done_reason']='error'
                    return httpx.Response(200,json=body)
                def client(**kw):
                    assert kw['trust_env'] is False and kw['follow_redirects'] is False
                    return real(**kw,transport=httpx.MockTransport(handler))
                with patch('rag_worker.desktop_inference.httpx.Client',side_effect=client),patch('rag_worker.desktop_inference.local_generate',side_effect=AssertionError('Fallback')):
                    try: generate([{'role':'user','content':'Synthetic'}],[]); raise AssertionError('Accepted '+fault)
                    except DesktopError as e: assert 'synthetic-server-secret' not in str(e)
                assert not any('stolen' in path for path in paths)
                if fault in ['cloud','no-completion','bad-context']: assert '/api/chat' not in paths
            with patch('rag_worker.desktop_inference.httpx.Client',side_effect=client):
                try: generate([{'role':'user','content':'x'*100001}],[]); raise AssertionError('Oversized prompt accepted')
                except DesktopError: pass
        ''')

    def test_operation_snapshot_survives_raw_config_change_and_local_never_calls_server(self):
        self.run_engine('''
            import httpx,numpy as np
            from unittest.mock import patch
            from rag_worker.desktop_config import save_settings,inference_settings
            from rag_worker.desktop_inference import encode,generate
            from rag_worker.desktop_models import identity
            first=dict(inference_mode='local',remote_url='http://127.0.0.1:8876',remote_token='synthetic-first',remote_consent=False,embedding_route='worker',embedding_consent=True,generation_route='worker',generation_consent=True)
            second=first | {'remote_url':'http://127.0.0.1:8877','remote_token':'synthetic-second'}
            save_settings(first); requests=[]
            def handler(request):
                requests.append(request)
                save_settings(second)
                if request.url.path.endswith('/identity'): return httpx.Response(200,json={'identity':identity(),'ready':{'embedding':True,'generation':True}})
                if request.url.path.endswith('/embed'): return httpx.Response(200,json={'identity':identity(),'vectors':np.ones((1,768)).tolist()})
                return httpx.Response(200,json={'identity':identity(),'text':'Synthetic','truncated':False})
            real=httpx.Client
            with patch('rag_worker.desktop_inference.httpx.Client',side_effect=lambda **kw:real(**kw,transport=httpx.MockTransport(handler))):
                with inference_settings():
                    encode(['Synthetic'],query=True)
                    generate([{'role':'user','content':'Synthetic'}],[])
                assert all(r.url.port==8876 and r.headers['Authorization']=='Bearer synthetic-first' for r in requests)
                generate([{'role':'user','content':'Synthetic'}],[])
                assert requests[-1].url.port==8877
            save_settings(first | {'embedding_route':'local','generation_route':'local','transcription_route':'local'})
            with patch('rag_worker.desktop_inference.httpx.Client',side_effect=AssertionError('Local reached server')),patch('rag_worker.desktop_inference.local_encode',return_value=np.ones((1,768))),patch('rag_worker.desktop_inference.local_generate',return_value={'text':'Synthetic'}):
                encode(['Synthetic']); generate([{'role':'user','content':'Synthetic'}],[])
        ''')

    def test_explicit_unsupported_roles_and_readiness_only_require_selected_media_roles(self):
        self.run_engine('''
            from unittest.mock import patch
            from PIL import Image
            from rag_worker.desktop_config import save_settings,DesktopError
            from rag_worker.desktop_inference import encode,test_connection
            from rag_worker.desktop_import import import_sources
            from rag_worker.desktop_api import state
            value=dict(inference_mode='local',remote_url='',remote_token='',remote_consent=False,embedding_route='ollama',transcription_route='ollama',generation_route='ollama',ollama_url='http://127.0.0.1:11434',ollama_model='synthetic:latest')
            save_settings(value)
            with patch('rag_worker.desktop_inference.httpx.Client',side_effect=AssertionError('Unsupported role contacted server')):
                assert not test_connection(value,roles=['embedding','transcription'])['ok']
                try: encode(['Synthetic']); raise AssertionError('Unsupported embeddings accepted')
                except DesktopError as e: assert 'unsupported' in str(e)
            value['embedding_route']='local'; save_settings(value)
            image=DATA/'synthetic.png'; Image.new('RGB',(8,8)).save(image); import_sources([str(image)])
            def model_state(role): return {'id':role,'status':'ready' if role=='embedding' else 'absent','packages_ready':True}
            with patch('rag_worker.desktop_api.model_state',side_effect=model_state):
                status=state()
                assert status['processing_ready']
                assert status['required_local_models']==['embedding']
                assert status['required_processing_models']==['embedding']
        ''')

    def test_known_legacy_space_migration_and_unknown_provenance_refusal(self):
        self.run_engine('''
            import json,numpy as np
            from rag_worker.embedding_space import embedding_identity,index_status
            from rag_worker.desktop_config import save_settings
            normalised=np.ones(768,dtype=np.float32)/np.sqrt(768)
            with database() as db:
                db.execute('DELETE FROM metadata')
                db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,has_audio,status,source_name,index_version) VALUES('r','Synthetic','/synthetic','hash',1,0,1,'indexed','x.wav',3)")
                db.execute("INSERT INTO passages VALUES('p','r',0,1,'Synthetic',NULL,?,NULL)",(normalised.astype(np.float32).tobytes(),))
            initialise()
            assert index_status()['identity']==embedding_identity()
            before=index_status()
            save_settings(dict(inference_mode='local',remote_url='',remote_token='',remote_consent=False,generation_route='ollama',ollama_url='http://127.0.0.1:11434',ollama_model='other:latest'))
            assert index_status()==before
            with database() as db:
                db.execute('DELETE FROM metadata')
                db.execute('UPDATE recordings SET index_version=1')
            initialise()
            assert not index_status()['compatible']
            assert index_status()['provenance']['decision']=='unknown-requires-reindex'
            with database() as db:
                assert db.execute('SELECT id FROM passages').fetchone()[0]=='p'
                assert db.execute('SELECT text_vector FROM passages').fetchone()[0]==normalised.astype(np.float32).tobytes()
        ''')

    def test_cached_transcript_does_not_require_an_unused_speech_provider(self):
        self.run_engine('''
            import hashlib,json,numpy as np
            from PIL import Image
            from unittest.mock import patch
            from rag_worker.desktop_config import save_settings
            from rag_worker.desktop_api import state
            source=DATA/'synthetic.wav'; source.write_bytes(b'synthetic cached audio')
            with database() as db:
                db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,has_audio,status,source_name) VALUES('r','Synthetic',?,'hash',1,0,1,'pending','x.wav')",(str(source),))
            (DATA/'transcripts').mkdir()
            (DATA/'transcripts/r.json').write_text(json.dumps({'source_sha256':'hash','engine':'Parakeet automatic transcript','cues':[{'start':0,'end':1,'text':'Synthetic'}]}))
            save_settings(dict(inference_mode='local',remote_url='',remote_token='',remote_consent=False,transcription_route='ollama',embedding_route='local'))
            with patch('rag_worker.desktop_api.model_state',side_effect=lambda role:{'id':role,'status':'ready' if role=='embedding' else 'absent','packages_ready':True}):
                current=state()
                assert current['required_processing_models']==['embedding']
                assert current['processing_ready']
        ''')

    def test_embedding_provider_identity_dimensions_and_revision_are_enforced_before_writes(self):
        self.run_engine('''
            import httpx,numpy as np
            from unittest.mock import patch
            from rag_worker.desktop_config import save_settings,DesktopError
            from rag_worker.desktop_inference import encode
            from rag_worker.desktop_models import identity
            value=dict(inference_mode='local',remote_url='http://127.0.0.1:8876',remote_token='synthetic',remote_consent=False,embedding_route='worker',embedding_consent=True)
            save_settings(value); real=httpx.Client
            for fault in ['revision','dimensions','vectors']:
                paths=[]
                def handler(request):
                    paths.append(request.url.path)
                    ident=identity()
                    if fault=='revision': ident['models']['embedding']['revision']='different'
                    if fault=='dimensions': ident['dimensions']=512
                    if request.url.path.endswith('identity'): return httpx.Response(200,json={'identity':ident,'ready':{'embedding':True}})
                    return httpx.Response(200,json={'identity':ident,'vectors':np.ones((1,512)).tolist()})
                with patch('rag_worker.desktop_inference.httpx.Client',side_effect=lambda **kw:real(**kw,transport=httpx.MockTransport(handler))):
                    try: encode(['Synthetic']); raise AssertionError('Incompatible '+fault+' accepted')
                    except DesktopError: pass
                if fault!='vectors': assert not any(path.endswith('embed') for path in paths)
            save_settings(value | {'embedding_route':'local'})
            with patch('rag_worker.desktop_inference.local_encode',return_value=np.ones((1,512))):
                try: encode(['Synthetic']); raise AssertionError('Wrong local dimensions accepted')
                except DesktopError: pass
        ''')

    def test_transcription_route_sends_only_bounded_normalised_audio_segments(self):
        self.run_engine('''
            import base64,io,json,wave,httpx
            from unittest.mock import patch
            from rag_worker.desktop_config import save_settings
            from rag_worker.desktop_inference import transcribe
            from rag_worker.desktop_models import identity
            source=DATA/'original-stereo.wav'
            with wave.open(str(source),'wb') as original:
                original.setnchannels(2); original.setsampwidth(2); original.setframerate(44100)
                original.writeframes(b'\\0'*(44100*4*121))
            save_settings(dict(inference_mode='local',remote_url='http://127.0.0.1:8876',remote_token='synthetic-audio-key',remote_consent=False,transcription_route='worker',transcription_consent=True,embedding_route='local',generation_route='local'))
            segments=[]
            def handler(request):
                assert request.headers['Authorization']=='Bearer synthetic-audio-key'
                if request.url.path.endswith('/identity'): return httpx.Response(200,json={'identity':identity(),'ready':{'transcription':True}})
                assert request.url.path=='/api/worker/transcribe'
                payload=json.loads(request.content)
                assert set(payload)=={'identity','audio'}
                raw=base64.b64decode(payload['audio'])
                with wave.open(io.BytesIO(raw)) as segment:
                    assert segment.getnchannels()==1 and segment.getframerate()==16000 and segment.getsampwidth()==2
                    assert 0<segment.getnframes()<=120*16000
                    segments.append(segment.getnframes())
                return httpx.Response(200,json={'identity':identity(),'cues':[{'start':0,'end':1,'text':'Synthetic speech'}]})
            real=httpx.Client
            with patch('rag_worker.desktop_inference.httpx.Client',side_effect=lambda **kw:real(**kw,transport=httpx.MockTransport(handler))),patch('rag_worker.desktop_inference.local_transcribe',side_effect=AssertionError('Local fallback')):
                cues=transcribe({'path':str(source),'duration':121})
                assert segments==[120*16000,16000]
                assert [cue['start'] for cue in cues]==[0,120]
        ''')

    def test_connection_results_isolate_an_unsupported_unused_role(self):
        self.run_engine('''
            import httpx
            from unittest.mock import patch
            from rag_worker.desktop_inference import test_connection
            from rag_worker.desktop_models import identity
            value=dict(inference_mode='local',remote_url='http://127.0.0.1:8876',remote_token='synthetic',remote_consent=False,embedding_route='worker',embedding_consent=True,transcription_route='ollama',generation_route='local')
            real=httpx.Client
            with patch('rag_worker.desktop_inference.httpx.Client',side_effect=lambda **kw:real(**kw,transport=httpx.MockTransport(lambda request:httpx.Response(200,json={'identity':identity(),'ready':{'embedding':True}})))):
                result=test_connection(value)
                assert not result['ok']
                assert result['roles']['embedding']['ok'], 'An unrelated unsupported role blocked the worker embedding probe'
                assert not result['roles']['transcription']['ok']
        ''')

    def test_generation_only_worker_does_not_require_its_unused_embedding_space(self):
        self.run_engine('''
            import httpx
            from unittest.mock import patch
            from rag_worker.desktop_config import save_settings
            from rag_worker.desktop_inference import generate,test_connection
            from rag_worker.desktop_models import identity
            worker=identity(); worker['dimensions']=512; worker['models']['embedding']['revision']='unused-other-space'
            value=dict(inference_mode='local',remote_url='http://127.0.0.1:8876',remote_token='synthetic',remote_consent=False,generation_route='worker',generation_consent=True,embedding_route='local',transcription_route='local')
            save_settings(value)
            def handler(request):
                if request.url.path.endswith('identity'): return httpx.Response(200,json={'identity':worker,'ready':{'generation':True}})
                return httpx.Response(200,json={'identity':worker,'text':'Synthetic','truncated':False})
            real=httpx.Client
            with patch('rag_worker.desktop_inference.httpx.Client',side_effect=lambda **kw:real(**kw,transport=httpx.MockTransport(handler))):
                assert test_connection(value,roles=['generation'])['ok']
                assert generate([{'role':'user','content':'Synthetic'}],[])['text']=='Synthetic'
        ''')
