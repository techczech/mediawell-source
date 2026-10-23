"""Real SQLite rebuild failure/retry regressions with synthetic inference."""
import unittest
import test_role_inference as roles


class InferenceRepairTests(unittest.TestCase):
    run_engine = roles.RoleInferenceTests.run_engine

    def test_incomplete_video_rebuild_never_completes_and_retry_preserves_references(self):
        self.run_engine(r"""
            import hashlib, json, numpy as np
            from unittest.mock import patch
            from PIL import Image
            from rag_worker.storage import write_json
            from rag_worker.desktop_jobs import run_processing, PENDING_PREDICATE
            from rag_worker.embedding_space import request_reindex, index_status
            from rag_worker.media_catalogue import coverage
            from rag_worker.ingestion import index_recording as real_index
            source = DATA / 'synthetic-video.mp4'; source.write_bytes(b'synthetic video fixture')
            sha = hashlib.sha256(source.read_bytes()).hexdigest()
            with database() as db:
                db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,has_audio,media_kind,source_name) VALUES('video','Synthetic',?,?,2,1,1,'video','synthetic-video.mp4')", (str(source),sha))
            write_json(DATA / 'transcripts/video.json', {'source_sha256':sha,'engine':'Synthetic cached speech','cues':[{'start':0,'end':2,'text':'Synthetic speech'}]})
            def vectors(inputs,*a,**kw): return np.ones((len(inputs),768),dtype=np.float32)
            def frame(recording, sample_time, path):
                Image.new('RGB',(8,8),'blue').save(path); return True
            with patch('rag_worker.desktop_inference.local_encode',side_effect=vectors), patch('rag_worker.ingestion.extract_frame',side_effect=frame):
                run_processing(lambda:False,lambda **kw:None)
            with database() as db:
                original = dict(db.execute('SELECT * FROM recordings').fetchone())
                ids = [r[0] for r in db.execute('SELECT id FROM passages')]
            assert len(ids)==1
            request_reindex()
            intermediate = []
            def inspect(*a,**kw):
                result = real_index(*a,**kw)
                intermediate.append(index_status()['rebuild']['status'])
                return result
            updates = []
            with patch('rag_worker.desktop_inference.local_encode',side_effect=vectors), patch('rag_worker.ingestion.extract_frame',return_value=False), patch('rag_worker.ingestion.index_recording',side_effect=inspect):
                run_processing(lambda:False,lambda **kw:updates.append(kw))
            assert index_status()['rebuild']['status']!='complete', 'Incomplete frame rebuild durably marked complete'
            assert intermediate and 'complete' not in intermediate, 'Rebuild completed before final processing outcome'
            assert updates[-1]['state']=='error'
            assert coverage()['searchable']==0 and coverage()['omitted']==1
            with database() as db:
                row = db.execute('SELECT * FROM recordings').fetchone()
                assert row['status']=='error' and row['error'] and row['visual_complete']==0
                assert db.execute(f'SELECT count(*) FROM recordings WHERE {PENDING_PREDICATE}').fetchone()[0]==1
                assert [r[0] for r in db.execute('SELECT id FROM passages')]==ids
            initialise()
            with patch('rag_worker.desktop_inference.local_encode',side_effect=vectors), patch('rag_worker.ingestion.extract_frame',side_effect=frame):
                run_processing(lambda:False,lambda **kw:updates.append(kw))
            assert index_status()['rebuild']['status']=='complete'
            assert updates[-1]['state']=='idle'
            assert coverage()['searchable']==1 and coverage()['omitted']==0
            with database() as db:
                row = db.execute('SELECT * FROM recordings').fetchone()
                assert row['status']=='indexed' and row['error'] is None and row['visual_complete']==1
                assert all(row[k]==original[k] for k in ('id','path','sha256','source_name'))
                assert [r[0] for r in db.execute('SELECT id FROM passages')]==ids
                assert db.execute('SELECT recording_id FROM passages WHERE id=?',(ids[0],)).fetchone()[0]==original['id']
        """)

    def test_mixed_rebuild_requires_visual_completion_and_clear_source_errors(self):
        self.run_engine(r"""
            import json
            from rag_worker.embedding_space import request_reindex, finish_reindex, index_status
            from rag_worker.desktop_jobs import PENDING_PREDICATE
            with database() as db:
                for id,kind,video,audio in [('audio','audio',0,1),('image','image',0,0),('silent','video',1,0),('speech','video',1,1)]:
                    db.execute('INSERT INTO recordings(id,title,path,sha256,duration,has_video,has_audio,media_kind,source_name,width,height) VALUES(?,?,?,?,?,?,?,?,?,8,8)',(id,id,'/synthetic/'+id,id,None if kind=='image' else 1,video,audio,kind,id))
            request_reindex()
            with database() as db:
                db.execute("UPDATE recordings SET status='indexed',index_version=3,visual_complete=1,error=NULL")
                db.execute("UPDATE recordings SET visual_complete=0 WHERE id='audio'")
                db.execute("UPDATE recordings SET visual_complete=0 WHERE id='silent'")
                finish_reindex(db)
                assert index_status(db)['rebuild']['status']!='complete', 'Silent video missing frames completed rebuild'
                db.execute("UPDATE recordings SET visual_complete=1 WHERE id='silent'")
                db.execute("UPDATE recordings SET error='Synthetic source error' WHERE id='image'")
                finish_reindex(db)
                assert index_status(db)['rebuild']['status']!='complete', 'Source error completed rebuild'
                assert db.execute(f'SELECT count(*) FROM recordings WHERE {PENDING_PREDICATE}').fetchone()[0]==1, 'Readiness omitted a source error'
                db.execute("UPDATE recordings SET error=NULL WHERE id='image'")
                finish_reindex(db)
                assert index_status(db)['rebuild']['status']=='complete', 'Valid audio/image/silent/speech mix did not complete'
                db.execute("UPDATE recordings SET error='Later source failure' WHERE id='image'")
                finish_reindex(db)
                assert index_status(db)['rebuild']['status']!='complete', 'Final source outcome left stale completion'
        """)

    def test_real_mixed_rebuild_pause_restart_and_stale_query_keep_evidence(self):
        self.run_engine(r"""
            import hashlib, numpy as np
            from PIL import Image
            from unittest.mock import patch
            from rag_worker.storage import write_json
            from rag_worker.desktop_config import private_json, DesktopError
            from rag_worker.desktop_jobs import run_processing, JobManager
            from rag_worker.embedding_space import request_reindex, index_status
            from rag_worker.ingestion import index_recording as real_index
            from rag_worker.media_catalogue import coverage
            from rag_worker.embeddings import search_result
            for id,kind,video,audio in [('audio','audio',0,1),('image','image',0,0),('silent','video',1,0),('speech','video',1,1)]:
                source=DATA/(id+'.png' if kind=='image' else id+'.media')
                if kind=='image': Image.new('RGB',(8,8),'blue').save(source)
                else: source.write_bytes(('Synthetic '+id).encode())
                sha=hashlib.sha256(source.read_bytes()).hexdigest()
                with database() as db:
                    db.execute('INSERT INTO recordings(id,title,path,sha256,duration,has_video,has_audio,media_kind,source_name,width,height) VALUES(?,?,?,?,?,?,?,?,?,8,8)',(id,id,str(source),sha,None if kind=='image' else 2,video,audio,kind,source.name))
                if audio: write_json(DATA/'transcripts'/(id+'.json'),dict(source_sha256=sha,engine='Synthetic cached speech',cues=[dict(start=0,end=2,text='Synthetic speech')]))
            def vectors(inputs,*a,**kw): return np.ones((len(inputs),768),dtype=np.float32)
            def frame(recording,time,path): Image.new('RGB',(8,8),'blue').save(path); return True
            with patch('rag_worker.desktop_inference.local_encode',side_effect=vectors), patch('rag_worker.ingestion.extract_frame',side_effect=frame):
                run_processing(lambda:False,lambda **kw:None)
                with database() as db:
                    ids=[tuple(r) for r in db.execute('SELECT id,recording_id FROM passages ORDER BY id')]
                    sources=[tuple(r) for r in db.execute('SELECT id,path,sha256 FROM recordings ORDER BY id')]
                request_reindex(); epoch=index_status()['epoch']
                processed=[]; updates=[]
                def track(recording,transcript):
                    value=real_index(recording,transcript); processed.append(recording['id']); return value
                with patch('rag_worker.ingestion.index_recording',side_effect=track):
                    run_processing(lambda:len(processed)==1,lambda **kw:updates.append(kw))
                assert updates[-1]['state']=='paused' and processed==['audio']
                assert coverage()['searchable']==1 and coverage()['omitted']==3
                assert index_status()['rebuild']['status']=='queued' and index_status()['epoch']==epoch
                private_json(DATA/'desktop-job.json',dict(state='processing',completed=1,queued=4))
                manager=JobManager()
                try:
                    manager.claim(); assert manager.job()['state']=='paused'
                finally: manager.close()
                initialise()
                run_processing(lambda:False,lambda **kw:updates.append(kw))
                assert updates[-1]['state']=='idle' and index_status()['rebuild']['status']=='complete'
                assert coverage()['searchable']==4 and coverage()['omitted']==0
                assert index_status()['epoch']==epoch
                with database() as db:
                    assert [tuple(r) for r in db.execute('SELECT id,recording_id FROM passages ORDER BY id')]==ids
                    assert [tuple(r) for r in db.execute('SELECT id,path,sha256 FROM recordings ORDER BY id')]==sources
                def changed_query(inputs,*a,**kw): request_reindex(); return vectors(inputs)
                with patch('rag_worker.desktop_inference.local_encode',side_effect=changed_query):
                    try: search_result('Synthetic'); raise AssertionError('Stale query accepted across epoch change')
                    except DesktopError as e: assert 'changed' in str(e).lower()
                assert index_status()['epoch']==epoch+1 and index_status()['rebuild']['status']=='queued'
                with database() as db: assert [tuple(r) for r in db.execute('SELECT id,recording_id FROM passages ORDER BY id')]==ids
        """)
