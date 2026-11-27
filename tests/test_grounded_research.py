"""Synthetic research contracts. Provider-authored judgements test plumbing, not model quality."""
import unittest
from tests import test_role_inference


class GroundedResearchTests(unittest.TestCase):
    run_engine = test_role_inference.RoleInferenceTests.run_engine

    FIXTURE = '''
import hashlib, json
from unittest.mock import patch
from rag_worker.research_types import ResearchInput
from rag_worker.research_operations import ResearchService
from rag_worker.research_storage import inspect_result

def source(sid, count=1, kind='audio', status='indexed'):
    from PIL import Image
    path=DATA/(sid+('.png' if kind=='image' else '.wav'))
    if kind=='image': Image.new('RGB',(8,8),'red').save(path)
    else: path.write_bytes(b'synthetic immutable audio')
    digest=hashlib.sha256(path.read_bytes()).hexdigest()
    with database() as db:
        db.execute('INSERT INTO recordings(id,title,path,sha256,duration,has_video,status,source_name,media_kind,has_audio,width,height,index_version,visual_complete) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,3,1)',
          (sid,sid,str(path),digest,None if kind=='image' else count*10,0,status,path.name,kind,0 if kind=='image' else 1,8 if kind=='image' else None,8 if kind=='image' else None))
        for n in range(count):
            db.execute('INSERT INTO passages(id,recording_id,start,end,text,frame) VALUES(?,?,?,?,?,?)',
              (sid+str(n),sid,None if kind=='image' else n*10,None if kind=='image' else n*10+10,
               'Late crucial correction: the grant was refused.' if n==count-1 else 'The grant was proposed.',str(path) if kind=='image' else None))
    return path

def ranked(*ids, media_kind=None):
    # Same shape as internal engine retrieval: public passages, private frame path,
    # library coverage and the index identity read in the ranking transaction.
    from rag_worker.storage import public_passage
    from rag_worker.media_catalogue import SOURCE_FIELDS, coverage
    from rag_worker.embedding_space import index_status
    with database() as db:
        rows=[db.execute(f"SELECT p.*,r.title,r.transcript_source,{SOURCE_FIELDS} FROM passages p JOIN recordings r ON r.id=p.recording_id WHERE p.id=?",(i,)).fetchone() for i in ids]
        return {'hits':[public_passage(r)|{'score':1.0,'_frame_path':r['frame']} for r in rows],
                'coverage':coverage('combined',None,media_kind,db),'index':index_status(db)}

calls=[]
def authored(prompt, images):
    data=json.loads(prompt[-1]['content'])
    calls.append((data, list(images)))
    ids=data['allowed_evidence_ids']
    consumed=data.get('judgement_ids', [])
    # Authored deterministic fixture responses, deliberately not a summary algorithm.
    return {'text':json.dumps({'claims':[{'text':'The grant was refused.' if any('Late crucial' in e.get('text','') for e in data.get('evidence',[])) or data['stage']!='span' else 'The grant was proposed.',
        'evidence_ids':ids[-1:], 'confidence':'medium', 'uncertainty':'Synthetic provider judgement.'}],
        'abstention':None, 'consumed_judgement_ids':consumed}), 'truncated':False}
service=ResearchService(generator=authored)
'''

    def run_case(self, body, **options):
        self.run_engine(self.FIXTURE + '\n' + body, **options)

    def test_summary_reads_late_evidence_and_reconciles_every_source(self):
        self.run_case('''
source('long', 17); source('other', 2)
result=service.run(ResearchInput(operation='summarise-selected',source_ids=['long','other'],agent='fixture'))
assert result['state']=='complete', result
assert result['coverage']['eligible_chunks']==19 and result['coverage']['judged_chunks']==19
span=[d for d,_ in calls if d['stage']=='span']
assert len(span)==19 and any('Late crucial' in e['text'] for d in span for e in d['evidence'])
assert sum(d['stage']=='source-reconcile' for d,_ in calls)>=2
assert any(d['stage']=='library-reconcile' for d,_ in calls)
assert result['claims'][0]['text']=='The grant was refused.'
assert len(result['judgements'])>19 and result['provenance']['prompt_version']
assert result['request']['source_ids']==['long','other']
assert result['provenance']['inference']['model']['revision']
assert 'path' not in json.dumps(result)
assert inspect_result(result['id'])['id']==result['id']
''')

    def test_ranked_answer_and_whole_item_use_different_scopes(self):
        self.run_case('''
source('long', 12)
with patch('rag_worker.embeddings.search_result',return_value=ranked('long0')):
    answer=service.run(ResearchInput(operation='ask',question='Was the grant accepted?',source_ids=['long']))
assert answer['state']=='complete', answer
assert answer['coverage']['eligible_chunks']==1
assert 'ranked' in answer['coverage']['limitation'].lower()
calls.clear()
summary=service.run(ResearchInput(operation='summarise-source',source_ids=['long']))
assert summary['coverage']['judged_chunks']==12
assert len([d for d,_ in calls if d['stage']=='span'])==12
''')

    def test_coverage_accounts_pending_failed_missing_and_unknown(self):
        self.run_case('''
source('ready'); source('queued',status='pending'); source('broken',status='error'); missing=source('gone'); missing.unlink()
r=service.run(ResearchInput(operation='summarise-selected',source_ids=['ready','queued','broken','gone','absent']))
assert r['state']=='partial',r
c=r['coverage']; assert (c['indexed'],c['pending'],c['failed'],c['missing'])==(2,1,1,2),c
assert c['judged_chunks']==1 and len(c['omissions'])==4
''')

    def test_no_support_and_bad_references_are_never_grounded_success(self):
        self.run_case('''
source('one')
for payload,state in [({'claims':[],'abstention':'The supplied evidence cannot answer this question.','consumed_judgement_ids':[]},'no-answer'),
 ({'claims':[{'text':'Invented','evidence_ids':['unknown'],'confidence':'high','uncertainty':''}],'abstention':None,'consumed_judgement_ids':[]},'untrusted')]:
    def respond(p,i):
        value=payload | {'consumed_judgement_ids':json.loads(p[-1]['content'])['judgement_ids']}
        return {'text':json.dumps(value),'truncated':False}
    svc=ResearchService(generator=respond)
    r=svc.run(ResearchInput(operation='summarise-source',source_ids=['one']))
    assert r['state']==state,r
    assert not r['claims']
    assert 'Invented' not in json.dumps(r)
''')

    def test_images_have_null_times_and_actual_vision_input(self):
        self.run_case('''
source('photo',kind='image')
r=service.run(ResearchInput(operation='summarise-source',source_ids=['photo']))
assert r['state']=='complete',r
assert calls[0][1] and r['evidence'][0]['start'] is None and r['evidence'][0]['end'] is None
assert r['evidence'][0]['image_url']=='/api/images/photo'
''')

    def test_unsupported_vision_refuses_before_content_transfer(self):
        self.run_case('''
source('photo',kind='image')
from rag_worker.desktop_config import save_settings, config
save_settings(config() | {'generation_route':'ollama','ollama_url':'http://127.0.0.1:11434','ollama_model':'synthetic:latest','ollama_digest':'a'*64,'generation_consent':True})
with patch('rag_worker.research_operations.generation_profile',return_value={'provider':'ollama','destination':'http://127.0.0.1:11434','consent':True,'model':{'id':'synthetic:latest','digest':'a'*64},'capabilities':['generation']}):
    r=service.run(ResearchInput(operation='summarise-source',source_ids=['photo']))
assert r['state']=='unsupported',r
assert not calls and r['coverage']['unsupported']==1
''')

    def test_truncation_and_provider_failure_preserve_partial_judgements(self):
        self.run_case('''
source('one',3)
def fail(prompt,images):
    if len(calls)==1: raise RuntimeError('private endpoint failure')
    return authored(prompt,images)
r=ResearchService(generator=fail).run(ResearchInput(operation='summarise-source',source_ids=['one']))
assert r['state']=='partial' and r['coverage']['judged_chunks']==1,r
assert not r['claims'] and 'private endpoint' not in json.dumps(r)
r=ResearchService(generator=lambda p,i:{'text':'untrusted truncated text','truncated':True}).run(ResearchInput(operation='summarise-source',source_ids=['one']))
assert r['state']=='untrusted' and not r['claims'],r
''')

    def test_cancel_resume_reuses_judgements_but_checks_snapshot(self):
        self.run_case('''
source('one',4)
r=service.run(ResearchInput(operation='summarise-source',source_ids=['one']),cancelled=lambda:len(calls)>=2)
assert r['state']=='cancelled' and r['coverage']['judged_chunks']==2,r
r=service.resume(r['id'])
assert r['state']=='complete' and len([d for d,_ in calls if d['stage']=='span'])==4,r
''')

    def test_source_index_and_evidence_edits_invalidate_operation(self):
        self.run_case('''
for mutation in ['source','index','text']:
    sid='one'+mutation; source(sid,3); calls.clear()
    def changed(prompt,images):
        response=authored(prompt,images)
        if len(calls)==1:
            if mutation=='source': (DATA/(sid+'.wav')).write_bytes(b'changed')
            elif mutation=='index':
                from rag_worker.embedding_space import request_reindex
                request_reindex()
            else:
                with database() as db: db.execute('UPDATE passages SET text=? WHERE id=?',('changed',sid+'1'))
        return response
    r=ResearchService(generator=changed).run(ResearchInput(operation='summarise-source',source_ids=[sid]))
    assert r['state']=='invalidated' and not r['claims'],r
''')

    def test_inference_destination_is_fixed_across_batches_and_resume(self):
        self.run_case('''
source('one',3)
from rag_worker.desktop_config import save_settings, config
seen=[]
def changed(prompt,images):
    seen.append(config()['generation_route'])
    save_settings(config() | {'generation_route':'worker','remote_url':'http://127.0.0.1:19877','remote_token':'fixture','generation_consent':True})
    return authored(prompt,images)
r=ResearchService(generator=changed).run(ResearchInput(operation='summarise-source',source_ids=['one']),cancelled=lambda:len(calls)>=1)
assert seen==['inherit'] and r['state']=='cancelled'
r=service.resume(r['id']); assert r['state']=='invalidated',r
''')

    def test_no_indexed_sources_and_input_validation(self):
        self.run_case('''
r=service.run(ResearchInput(operation='summarise-selected',source_ids=['absent']))
assert r['state']=='no-evidence' and not calls
from pydantic import ValidationError
for value in [dict(operation='summarise-source',source_ids=[]),dict(operation='ask',question=' '),dict(operation='summarise-selected',source_ids=['../private']),dict(operation='ask',question='hi',unknown=True)]:
    try: ResearchInput(**value); raise AssertionError('Invalid input accepted')
    except ValidationError: pass
''')

    def test_api_validation_and_markdown_keep_provenance_without_paths(self):
        self.run_case('''
source('one')
r=service.run(ResearchInput(operation='summarise-source',source_ids=['one'],agent='authored-fixture'))
from rag_worker.research_markdown import render_markdown
text=render_markdown(r)
assert 'mediawell://evidence/' in text and 'authored-fixture' in text and r['id'] in text
assert str(DATA) not in text and 'file://' not in text and 'source_hash' in text
from fastapi.testclient import TestClient
from rag_worker.api import app
headers={'Authorization':'Bearer synthetic-launch-token','Origin':'http://127.0.0.1:19876'}
with TestClient(app,base_url='http://127.0.0.1:19876',headers=headers) as client:
    result=client.get('/api/research/results/'+r['id']); assert result.status_code==200,result.text
    assert client.get('/api/research/results/'+r['id']+'/markdown').json()['markdown']==text
    assert client.post('/api/research/operations',json={'operation':'summarise-source','source_ids':[]}).status_code==422
    assert client.get('/api/research/results/no-such-result').status_code==404
''')

    def test_background_api_control_evidence_recovery_and_validation(self):
        self.run_case('''
source('one',4)
import threading,time
from fastapi.testclient import TestClient
from rag_worker.api import app
from rag_worker.research_api import manager
manager.service=ResearchService(generator=authored)
headers={'Authorization':'Bearer synthetic-launch-token','Origin':'http://127.0.0.1:19876'}
with TestClient(app,base_url='http://127.0.0.1:19876',headers=headers) as client:
    r=client.post('/api/research/operations',json={'operation':'summarise-source','source_ids':['one'],'agent':'api-fixture'})
    assert r.status_code==202,r.text
    rid=r.json()['id']
    for _ in range(200):
        value=client.get('/api/research/results/'+rid).json()
        if value['state'] not in {'queued','running'}: break
        time.sleep(.01)
    assert value['state']=='complete',value
    eid=value['evidence'][0]['id']
    ev=client.get('/api/research/results/'+rid+'/evidence/'+eid)
    assert ev.status_code==200 and ev.json()['current'] is True,ev.text
    assert ev.json()['passage']['recording_id']=='one'
    assert client.get('/api/research/results/'+rid+'/evidence/unknown').status_code==404
    assert any(v['id']==rid for v in client.get('/api/research/results').json())
    assert client.post('/api/research/results/'+rid+'/control',json={'action':'resume','agent':'api-fixture'}).status_code==409
    assert client.post('/api/research/operations',json={'operation':'summarise-source','source_ids':['one'],'path':'/private'}).status_code==422
    with database() as db: db.execute("UPDATE passages SET text='changed' WHERE id='one0'")
    ev=client.get('/api/research/results/'+rid+'/evidence/'+eid).json()
    assert ev['current'] is False and ev['passage'] is None
from rag_worker.research_storage import recover_results
pending=service.create(ResearchInput(operation='summarise-source',source_ids=['one']))
recover_results()
assert inspect_result(pending['id'])['state']=='interrupted'
''')

    def test_long_spans_are_all_read_and_scope_limits_never_truncate(self):
        self.run_case('''
source('long')
text='žluťoučký '*700+'Late crucial correction.'
with database() as db: db.execute('UPDATE passages SET text=? WHERE id=?',(text,'long0'))
r=service.run(ResearchInput(operation='summarise-source',source_ids=['long']))
assert r['state']=='complete',r
assert ''.join(e['text'] for e in r['evidence'])==text
assert r['coverage']['judged_chunks']==r['coverage']['eligible_chunks']>3
with patch('rag_worker.research_evidence.MAX_CHUNKS',1):
    r=service.run(ResearchInput(operation='summarise-source',source_ids=['long']))
assert r['state']=='unsupported' and not r['claims'],r
''')

    def test_api_cancellation_resume_busy_and_typed_search(self):
        self.run_case('''
source('one',4)
import threading,time
from fastapi.testclient import TestClient
from rag_worker.api import app
from rag_worker.research_api import manager
entered=threading.Event();release=threading.Event()
def delayed(p,i):
    entered.set();release.wait(4);return authored(p,i)
manager.service=ResearchService(generator=delayed)
with TestClient(app,base_url='http://127.0.0.1:19876',headers={'Authorization':'Bearer synthetic-launch-token'}) as client:
    r=client.post('/api/research/operations',json={'operation':'summarise-source','source_ids':['one']}).json();rid=r['id']
    assert entered.wait(4)
    progress=client.get('/api/research/results/'+rid+'/progress')
    assert progress.status_code==200 and progress.json()['state']=='running',progress.text
    assert 'judgements' not in progress.json() and 'evidence' not in progress.json()
    assert client.post('/api/research/operations',json={'operation':'summarise-source','source_ids':['one']}).status_code==409
    assert client.post('/api/research/results/'+rid+'/control',json={'action':'cancel','agent':'cancelling-agent'}).status_code==202
    release.set()
    for _ in range(200):
        r=client.get('/api/research/results/'+rid).json()
        if r['state']=='cancelled':break
        time.sleep(.01)
    assert r['state']=='cancelled' and r['coverage']['judged_chunks']==1,r
    assert client.post('/api/research/results/'+rid+'/control',json={'action':'resume','agent':'resuming-agent'}).status_code==202
    for _ in range(200):
        r=client.get('/api/research/results/'+rid).json()
        if r['state']=='complete':break
        time.sleep(.01)
    assert r['state']=='complete',r
    assert len([d for d,_ in calls if d['stage']=='span'])==4
    with patch('rag_worker.embeddings.search_result',return_value={'hits':[],'coverage':{'omitted':1}}):
        found=client.post('/api/research/search',json={'query':'evidence','agent':'search-agent'}).json()
    assert found['agent']=='search-agent' and found['coverage']['omitted']==1
    assert client.post('/api/research/search',json={'query':'x','url':'https://elsewhere'}).status_code==422
''')

    def test_markdown_images_are_portable_verified_assets_not_private_paths(self):
        self.run_case('''
source('photo',kind='image')
r=service.run(ResearchInput(operation='summarise-source',source_ids=['photo']))
from rag_worker.research_storage import load_result
from rag_worker.research_markdown import build_export
import base64
value,snapshot=load_result(r['id'])
export=build_export(value,snapshot)
assert len(export['assets'])==1,export
asset=export['assets'][0]
assert base64.b64decode(asset['data'])==(DATA/'photo.png').read_bytes()
assert '![' in export['markdown'] and r['id']+'.assets/'+asset['name'] in export['markdown']
assert str(DATA) not in json.dumps(export) and 'file://' not in json.dumps(export)
(DATA/'photo.png').write_bytes(b'changed')
export=build_export(value,snapshot)
assert not export['assets'] and 'Image previews omitted' in export['markdown']
''')

    def test_production_generation_uses_pinned_worker_for_every_judgement(self):
        self.run_case('''
import threading
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
from rag_worker.desktop_config import config,save_settings
from rag_worker.desktop_models import identity
source('one',2)
requests=[]
class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args):pass
    def do_GET(self):
        requests.append((self.path,self.headers.get('Authorization')))
        raw=json.dumps({'identity':identity(),'ready':{'generation':True}}).encode()
        self.send_response(200);self.end_headers();self.wfile.write(raw)
    def do_POST(self):
        requests.append((self.path,self.headers.get('Authorization')))
        data=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        response=authored(data['prompt'],data['images'])
        if len(calls)==1:
            save_settings(config()|{'remote_url':'http://127.0.0.1:19899','remote_token':'different-synthetic-key','generation_consent':False})
        raw=json.dumps(response|{'identity':data['identity']}).encode()
        self.send_response(200);self.end_headers();self.wfile.write(raw)
server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
thread=threading.Thread(target=server.serve_forever);thread.start()
try:
    endpoint='http://127.0.0.1:'+str(server.server_port)
    save_settings(config()|{'generation_route':'worker','generation_consent':True,'remote_url':endpoint,'remote_token':'synthetic-worker-key'})
    r=ResearchService().run(ResearchInput(operation='summarise-source',source_ids=['one']))
    assert r['state']=='complete',r
    assert r['coverage']['judged_chunks']==2
    assert r['provenance']['inference']['destination']==endpoint
    assert all(auth=='Bearer synthetic-worker-key' for _,auth in requests)
    assert sum(path=='/api/worker/generate' for path,_ in requests)==3
    assert 'synthetic-worker-key' not in json.dumps(r) and 'different-synthetic-key' not in json.dumps(r)
    assert config()['remote_url']=='http://127.0.0.1:19899'
finally:
    server.shutdown();server.server_close();thread.join()
''')

if __name__=='__main__': unittest.main()
