"""Engine seams the teaching example relies on: per-engine import confirmations,
the example's owned import root and shared verified model detection."""
import unittest
import test_desktop_engine


class TeachingEngineTests(unittest.TestCase):
    run_engine = test_desktop_engine.DesktopEngineTests.run_engine

    def test_confirmation_is_bound_to_engine_instance_and_data_root(self):
        self.run_engine('''
            import json, os, subprocess, sys, tempfile
            from PIL import Image
            from fastapi.testclient import TestClient
            from rag_worker import desktop_api
            from rag_worker.api import app
            image=DATA/'still.png'; Image.new('RGB',(9,7),'blue').save(image)
            auth={'Authorization':'Bearer synthetic-launch-token'}
            with TestClient(app,base_url='http://127.0.0.1:19876',headers=auth) as client:
                plan=client.post('/api/desktop/import/preview',json={'paths':[str(image)]}).json()
                # Another synthetic project database never sees this review.
                other=tempfile.mkdtemp(prefix='teaching-other-')
                env=dict(os.environ,SESSION_SEARCH_DATA=other)
                code=("from fastapi.testclient import TestClient; from rag_worker.api import app; import sys\\n"
                      "with TestClient(app,base_url='http://127.0.0.1:19876',headers={'Authorization':'Bearer synthetic-launch-token'}) as c:\\n"
                      " sys.exit(0 if c.post('/api/desktop/import',json={'confirmation_id':sys.argv[1]}).status_code==409 else 3)")
                assert subprocess.run([sys.executable,'-c',code,plan['confirmation_id']],env=env).returncode==0
                # A restarted engine (new instance) refuses the old review in the same root.
                original=desktop_api.INSTANCE
                desktop_api.INSTANCE='restarted-engine'
                assert client.post('/api/desktop/import',json={'confirmation_id':plan['confirmation_id']}).status_code==409
                assert client.post('/api/desktop/import/cancel',json={'confirmation_id':plan['confirmation_id']}).status_code==409
                desktop_api.INSTANCE=original
                assert client.get('/api/recordings').json()==[]
                assert client.post('/api/desktop/import',json={'confirmation_id':plan['confirmation_id']}).status_code==200
        ''')

    def test_example_engine_imports_only_owned_inputs(self):
        self.run_engine('''
            import os
            from PIL import Image
            owned=DATA/'example-inputs'; owned.mkdir()
            os.environ['SESSION_SEARCH_IMPORT_ROOT']=str(owned)
            from fastapi.testclient import TestClient
            from rag_worker.api import app
            inside=owned/'seed.png'; Image.new('RGB',(5,4),'green').save(inside)
            outside=DATA/'user.png'; Image.new('RGB',(5,4),'red').save(outside)
            (owned/'link.png').symlink_to(outside)
            with TestClient(app,base_url='http://127.0.0.1:19876',headers={'Authorization':'Bearer synthetic-launch-token'}) as client:
                for paths in ([str(outside)],[str(owned/'link.png')],[str(owned/'..'/'user.png')],[str(DATA)],[str(inside),str(outside)]):
                    refused=client.post('/api/desktop/import/preview',json={'paths':paths})
                    assert refused.status_code==409 and 'only its own synthetic media' in refused.json()['detail'],(paths,refused.text)
                assert not (DATA/'desktop-import-preview.json').exists()
                accepted=client.post('/api/desktop/import/preview',json={'paths':[str(owned)]})
                assert accepted.status_code==200 and accepted.json()['imported']==1,accepted.text
        ''')

    def test_shared_verified_model_cache_is_ready_without_a_root_record(self):
        self.run_engine('''
            import os
            from rag_worker.desktop_models import CATALOGUE, model_state
            from rag_worker.desktop_config import private_json
            assert model_state('transcription')['status']=='absent'
            row=CATALOGUE['transcription']
            snapshot=Path(os.environ['HF_HOME'])/'hub'/('models--'+row['repo'].replace('/','--'))/'snapshots'/row['revision']
            snapshot.mkdir(parents=True)
            for name in row['files'][:-1]: (snapshot/name).write_bytes(b'synthetic')
            assert model_state('transcription')['status']=='absent', 'incomplete pinned files are not ready'
            (snapshot/row['files'][-1]).write_bytes(b'synthetic')
            assert model_state('transcription')['status']=='ready'
            # An explicit record in this data root still wins (cancelled/failed downloads).
            private_json(DATA/'desktop-model-transcription.json',{'status':'error','error':'Download failed. Check network and free space, then retry.'})
            assert model_state('transcription')['status']=='error'
        ''')


if __name__ == "__main__":
    unittest.main()
