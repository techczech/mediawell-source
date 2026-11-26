"""Regressions for the independent grounded-research review: ranked-answer evidence scope,
retrieval binding, live evidence projection, reading persistence and worker failure."""
import unittest
from tests import test_grounded_research


class GroundedResearchRepairTests(unittest.TestCase):
    run_engine = test_grounded_research.GroundedResearchTests.run_engine
    run_case = test_grounded_research.GroundedResearchTests.run_case
    FIXTURE = test_grounded_research.GroundedResearchTests.FIXTURE

    def test_ask_reads_and_hashes_only_retrieved_sources(self):
        self.run_case('''
source('hit',2); source('other',3); gone=source('gone'); gone.unlink()
import rag_worker.research_evidence as ev
hashed=[]; real=ev.file_hash
def spy(filename, **identity):
    hashed.append(Path(filename).name); return real(filename, **identity)
with patch('rag_worker.embeddings.search_result',return_value=ranked('hit1')), patch.object(ev,'file_hash',spy):
    r=service.run(ResearchInput(operation='ask',question='Was the grant refused?'))
assert r['state']=='complete',r
assert hashed==['hit.wav'],hashed
c=r['coverage']
assert c['omissions']==[] and c['missing']==0 and c['resolved_source_ids']==['hit'],c
assert c['eligible_chunks']==1 and c['eligible_sources']==1 and r['evidence'][0]['passage_id']=='hit1'
# Library-wide counts remain the retrieval's own, separate from evidence counters.
assert c['retrieval']['total']==3,c
''')

    def test_filtered_hits_beyond_catalogue_prefix_and_filtered_requests(self):
        self.run_case('''
import hashlib
with database() as db:
    for n in range(520):
        sid='a%03d'%n; path=DATA/(sid+'.wav'); path.write_bytes(b'synthetic '+sid.encode())
        db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,status,source_name,media_kind,has_audio,index_version,visual_complete) VALUES(?,?,?,?,10,0,'indexed',?,'audio',1,3,1)",
          (sid,sid,str(path),hashlib.sha256(path.read_bytes()).hexdigest(),path.name))
source('zphoto',kind='image')
with patch('rag_worker.embeddings.search_result',return_value=ranked('zphoto0',media_kind='image')):
    r=service.run(ResearchInput(operation='ask',question='What is shown?',media_kind='image'))
assert r['state']=='complete',r
assert [e['source_id'] for e in r['evidence']]==['zphoto'] and r['coverage']['omissions']==[],r['coverage']
r=service.run(ResearchInput(operation='summarise-selected',source_ids=['a000','zphoto'],media_kind='image'))
c=r['coverage']
assert r['state']=='complete',r
assert c['missing']==0 and c['omissions']==[] and c['filtered']==1,c
assert c['exclusions']==[{'source_id':'a000','reason':'excluded-by-media-filter'}],c
r=service.run(ResearchInput(operation='summarise-selected',source_ids=['a000','zphoto','absent'],media_kind='image'))
c=r['coverage']
assert r['state']=='partial' and c['missing']==1 and c['omissions']==[{'source_id':'absent','reason':'missing-catalogue-source'}],c
''')

    def test_ask_refuses_index_or_evidence_change_after_retrieval(self):
        self.run_case('''
from rag_worker.embedding_space import request_reindex
for change in ['text','frame','deleted','index']:
    sid='one'+change; source(sid,2); calls.clear()
    def retrieve(*args,**kwargs):
        value=ranked(sid+'1')
        with database() as db:
            if change=='text': db.execute("UPDATE passages SET text='Changed after ranking.' WHERE id=?",(sid+'1',))
            elif change=='frame': db.execute("UPDATE passages SET frame='/elsewhere.png' WHERE id=?",(sid+'1',))
            elif change=='deleted': db.execute("DELETE FROM passages WHERE id=?",(sid+'1',))
        if change=='index': request_reindex()
        return value
    with patch('rag_worker.embeddings.search_result',side_effect=retrieve):
        r=service.run(ResearchInput(operation='ask',question='Was the grant refused?',source_ids=[sid]))
    assert r['state']=='invalidated' and not calls and not r['evidence'] and not r['claims'],(change,r)
    assert 'Changed after ranking' not in json.dumps(r)
''')

    def test_live_evidence_matches_saved_span_when_reprocessed_during_check(self):
        self.run_case('''
source('one',2)
r=service.run(ResearchInput(operation='summarise-source',source_ids=['one']))
item=r['evidence'][0]
from fastapi.testclient import TestClient
from rag_worker.api import app
import rag_worker.research_evidence as ev
real=ev.file_identity; mutated=[]
def racing(filename, **identity):
    # A reprocess commits while the snapshot's file identities are being checked.
    if not mutated:
        mutated.append(True)
        with database() as db: db.execute("UPDATE passages SET text='Reprocessed later.' WHERE id=?",(item['passage_id'],))
    return real(filename, **identity)
with TestClient(app,base_url='http://127.0.0.1:19876',headers={'Authorization':'Bearer synthetic-launch-token'}) as client:
    url='/api/research/results/'+r['id']+'/evidence/'+item['id']
    with patch.object(ev,'file_identity',racing):
        body=client.get(url).json()
    assert mutated
    if body['current']:
        live=body['passage']
        assert live['text'][item['char_start']:item['char_end']]==item['text'] and live['start']==item['start'],body
    body=client.get(url).json()
    assert body['current'] is False and body['passage'] is None and body['evidence']['text']==item['text'],body
''')

    def test_readings_are_appended_without_rewriting_snapshot(self):
        self.run_case('''
import rag_worker.research_storage as storage
real=storage.json
class Counting:
    loads=staticmethod(real.loads)
    written=0
    @classmethod
    def dumps(cls,value,**kw):
        text=real.dumps(value,**kw); cls.written+=len(text); return text
def written(count):
    sid='scale%d'%count; source(sid,count)
    with database() as db:
        db.execute('UPDATE passages SET text=? WHERE recording_id=?',('Synthetic transcript sentence. '*40,sid))
    Counting.written=0
    with patch.object(storage,'json',Counting):
        r=service.run(ResearchInput(operation='summarise-source',source_ids=[sid]))
    assert r['state']=='complete' and len(r['judgements'])==2*count-1,r
    return Counting.written,r
(small,_),(large,r)=written(32),written(128)
# Four times the spans: linear checkpointing writes about four times as much; the
# previous full rewrite per reading grew with the square (about sixteen times).
assert large<small*6,(small,large)
with database() as db:
    stored=db.execute('SELECT COUNT(*) FROM research_judgements WHERE result_id=?',(r['id'],)).fetchone()[0]
assert stored==len(r['judgements']),stored
''', timeout=120)  # 318 persisted judgements across two runs, with a hard deadline under Studio load.

    def test_saved_results_in_previous_layout_remain_readable_and_resumable(self):
        self.run_case('''
source('one',4)
from rag_worker.research_storage import load_result
from rag_worker.research_evidence import catalogue_fingerprint, _legacy_rows
r=service.run(ResearchInput(operation='summarise-source',source_ids=['one']),cancelled=lambda:len(calls)>=2)
assert r['state']=='cancelled',r
value,snapshot=load_result(r['id'])
legacy=dict(snapshot); del legacy['scope_ids']
with database() as db:
    legacy['scope_fingerprint']=catalogue_fingerprint(db,None,_legacy_rows(db,legacy['source_ids']))
    # Exactly the previous layout: readings and evidence inline, no appended rows.
    db.execute('UPDATE research_operations SET result=?,snapshot=? WHERE id=?',(json.dumps(value),json.dumps(legacy),r['id']))
    db.execute('DELETE FROM research_judgements WHERE result_id=?',(r['id'],))
again,_=load_result(r['id'])
assert again['judgements']==value['judgements'] and again['evidence']==value['evidence']
before=len([d for d,_ in calls if d['stage']=='span'])
r=service.resume(r['id'])
assert r['state']=='complete',r
assert len([d for d,_ in calls if d['stage']=='span'])==4 and before==2
value,_=load_result(r['id'])
assert value['judgements']==r['judgements'] and value['evidence']==r['evidence']
with database() as db:
    header=json.loads(db.execute('SELECT result FROM research_operations WHERE id=?',(r['id'],)).fetchone()[0])
assert 'judgements' not in header and 'evidence' not in header
# A whole-library ask saved before scope identities keeps its legacy fingerprint.
with patch('rag_worker.embeddings.search_result',return_value=ranked('one0')):
    ask=service.run(ResearchInput(operation='ask',question='Was the grant refused?'))
value,snapshot=load_result(ask['id'])
del snapshot['scope_ids']
with database() as db:
    snapshot['scope_fingerprint']=catalogue_fingerprint(db,None,_legacy_rows(db,[]))
    db.execute('UPDATE research_operations SET snapshot=? WHERE id=?',(json.dumps(snapshot),ask['id']))
from rag_worker.research_evidence import current_evidence
_,snapshot=load_result(ask['id'])
assert current_evidence(snapshot,value['evidence'][0])['id']=='one0'
''')

    def test_worker_failure_outside_operation_is_reported_and_recoverable(self):
        self.run_case('''
import sqlite3,time
import rag_worker.research_operations as ops
import rag_worker.research_jobs as jobs
from rag_worker.research_jobs import ResearchJobs
real=ops.load_result
failures=[1]
def locked(result_id):
    if failures[0]:
        failures[0]-=1; raise sqlite3.OperationalError('database is locked')
    return real(result_id)
manager=ResearchJobs(); manager.service=ResearchService(generator=authored)
with patch.object(ops,'load_result',locked):
    r=manager.submit(request=ResearchInput(operation='summarise-source',source_ids=['absent-yet']))
    manager.thread.join(5)
saved=inspect_result(r['id'])
assert saved['state']=='interrupted' and 'storage' in saved['message'],saved
assert manager.live(saved)['state']=='interrupted'
# Storage cannot write either: nothing durable, but this session reports the truth.
from fastapi.testclient import TestClient
from rag_worker.api import app
from rag_worker import research_api
source('one',2)
with TestClient(app,base_url='http://127.0.0.1:19876',headers={'Authorization':'Bearer synthetic-launch-token'}) as client:
    research_api.manager.service=ResearchService(generator=authored)
    failures[0]=1
    def unwritable(*args,**kwargs): raise sqlite3.OperationalError('database or disk is full')
    with patch.object(ops,'load_result',locked), patch.object(jobs,'save_result',unwritable):
        started=client.post('/api/research/operations',json={'operation':'summarise-source','source_ids':['one']})
        assert started.status_code==202,started.text
        rid=started.json()['id']
        research_api.manager.thread.join(5)
    with database() as db:
        assert db.execute('SELECT state FROM research_operations WHERE id=?',(rid,)).fetchone()[0]=='queued'
    shown=client.get('/api/research/results/'+rid).json()
    assert shown['state']=='interrupted' and 'storage' in shown['message'],shown
    assert client.get('/api/research/results/'+rid+'/progress').json()['state']=='interrupted'
    assert next(v for v in client.get('/api/research/results').json() if v['id']==rid)['state']=='interrupted'
    # Ownership is released: the same result resumes and completes.
    resumed=client.post('/api/research/results/'+rid+'/control',json={'action':'resume','agent':'fixture'})
    assert resumed.status_code==202,resumed.text
    for _ in range(200):
        value=client.get('/api/research/results/'+rid).json()
        if value['state'] not in {'queued','running'}: break
        time.sleep(.01)
    assert value['state']=='complete',value
# Restart recovery still persists interruption for records left running.
pending=service.create(ResearchInput(operation='summarise-source',source_ids=['one']))
from rag_worker.research_storage import recover_results
recover_results()
assert inspect_result(pending['id'])['state']=='interrupted'
''')

    def test_live_does_not_project_interrupted_over_persisted_completion(self):
        self.run_case('''
import threading
from rag_worker.research_storage import load_result, save_result, list_results, inspect_progress
from rag_worker.research_jobs import ResearchJobs
from rag_worker.desktop_config import DesktopError
source('one')
r=service.run(ResearchInput(operation='summarise-source',source_ids=['one']))
complete,_=load_result(r['id'])
complete['state']='running'; save_result(complete)
stale_full,_=load_result(r['id'])
stale_list=next(v for v in list_results() if v['id']==r['id'])
stale_progress=inspect_progress(r['id'])
# Completion adds this full-result field after each caller has loaded its projection.
complete['state']='complete'; complete['message']='Fresh completion message'
complete['coverage']=dict(complete['coverage'], completion_marker='fresh coverage')
complete['completion_detail']='available only after completion'
save_result(complete)
manager=ResearchJobs(); manager.result_id=r['id']; manager.thread=threading.Thread(target=lambda:None)
shown_full=manager.live(stale_full)
shown_list=manager.live(stale_list)
shown_progress=manager.live(stale_progress)
assert shown_full['state']=='complete' and shown_full['completion_detail']=='available only after completion',shown_full
assert set(shown_list)=={'id','state','request','created','updated','coverage'},shown_list
assert shown_list['state']=='complete' and shown_list['coverage']['completion_marker']=='fresh coverage',shown_list
assert set(shown_progress)=={'id','state','coverage','message','updated'},shown_progress
assert shown_progress['state']=='complete' and shown_progress['message']=='Fresh completion message',shown_progress
assert shown_progress['coverage']['completion_marker']=='fresh coverage',shown_progress
try:
    manager.submit(result_id=r['id'])
except DesktopError:
    pass
else:
    raise AssertionError('a completed result must not be presented as resumable')
''')

    def test_maximal_cli_request_is_valid_typed_input(self):
        # desktop/tests/mediawell-content-access.test.cjs sends this request through the
        # socket; its byte bound is derived from these maxima. Raising one must fail here.
        from rag_worker.research_types import ResearchInput
        ids = [('s%04d' % n).ljust(100, 'x') for n in range(512)]
        value = ResearchInput(operation='summarise-selected', question='\x01' * 2000, instructions='\x02' * 2000,
                              source_ids=ids, media_kind='image', limit=6, agent='\u00e9' * 119 + '"')
        self.assertEqual(len(value.source_ids), 512)
        for field, limit in [('question', 2000), ('instructions', 2000), ('agent', 120), ('source_ids', 512)]:
            self.assertEqual(next(m.max_length for m in ResearchInput.model_fields[field].metadata if hasattr(m, 'max_length')), limit)
        with self.assertRaises(ValueError):
            ResearchInput(operation='summarise-selected', source_ids=['s' * 101])


if __name__ == '__main__':
    unittest.main()
