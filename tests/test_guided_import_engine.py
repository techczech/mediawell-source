"""Guided import uses existing authenticated path and confirmation authority."""
import unittest
import test_desktop_engine as engine_tests


class GuidedImportEngineTests(unittest.TestCase):
    run_engine = engine_tests.DesktopEngineTests.run_engine
    # Keep only this file's focused tests; the parent suite is run separately.
    def test_analysis_authority_and_confirmation_outcome(self):
        self.run_engine('''
            import os, time
            from unittest.mock import patch
            from fastapi.testclient import TestClient
            from rag_worker.api import app
            from rag_worker.desktop_api import manager
            from rag_worker.desktop_import import import_sources
            image=DATA/'test.png'
            from PIL import Image
            Image.new('RGB',(2,2),'red').save(image)
            client=TestClient(app)
            headers={'Authorization':'Bearer synthetic-launch-token', 'Origin':'http://127.0.0.1:19876', 'Host':'127.0.0.1:19876'}
            def post(route, body): return client.post('/api/desktop/'+route,json=body,headers=headers)
            assert client.post('/api/desktop/import/analyse',json={'paths':[str(image)]}).status_code==403
            with patch('rag_worker.desktop_import.import_sources',side_effect=AssertionError('deep import')):
                result=post('import/analyse',{'paths':[str(image)]})
                assert result.status_code==200, result.text
                assert result.json()['counts']['image']==1
            assert not (DATA/'desktop-import-preview.json').exists()
            assert post('import/analyse',{'paths':['relative.png']}).status_code==409
            os.environ['SESSION_SEARCH_IMPORT_ROOT']=str(DATA/'seed')
            (DATA/'seed').mkdir()
            assert post('import/analyse',{'paths':[str(image)]}).status_code==409
            del os.environ['SESSION_SEARCH_IMPORT_ROOT']
            review=post('import/preview',{'paths':[str(image)]})
            assert review.status_code==200, review.text
            token=review.json()['confirmation_id']
            assert review.json()['imported']==1, review.text
            started=post('import',{'confirmation_id':token})
            assert started.status_code==200, started.text
            assert started.json()['job']['import_id']==token
            until=time.monotonic()+10
            while manager.busy() and time.monotonic()<until: time.sleep(.05)
            job=manager.job()
            assert job['import_id']==token, job
            assert job['import_report']['imported']==1, job
            assert job['state']=='idle', job
            assert post('import',{'confirmation_id':token}).status_code==409
            with database() as db:
                assert db.execute('SELECT count(*) FROM recordings').fetchone()[0]==1
                assert db.execute('SELECT status FROM recordings').fetchone()[0]=='pending'
            manager.close()
        ''')

