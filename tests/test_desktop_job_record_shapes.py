"""Desktop JSON recovery with generated records and no workers or downloads."""
import unittest
import test_desktop_engine as engine_tests


class DesktopJobRecordShapeTests(unittest.TestCase):
    run_engine = engine_tests.DesktopEngineTests.run_engine

    def test_startup_keeps_unrecognised_job_and_model_records(self):
        self.run_engine("""
            from rag_worker.desktop_jobs import JobManager, JOB
            from rag_worker.desktop_models import CATALOGUE

            job = DATA / JOB
            model = DATA / 'desktop-model-generation.json'
            assert 'generation' in CATALOGUE
            job.write_bytes(b'[]')
            model.write_bytes(b'null')
            manager = JobManager()
            try:
                manager.claim()
                assert manager.job()['state'] == 'idle'
                assert job.read_bytes() == b'[]'
                assert model.read_bytes() == b'null'
            finally:
                manager.close()
        """)

    def test_startup_recovers_valid_states_and_keeps_other_bad_records(self):
        self.run_engine("""
            from rag_worker.desktop_config import private_json, read_json
            from rag_worker.desktop_jobs import JobManager, JOB

            job = DATA / JOB
            status = DATA / 'desktop-model-generation.json'
            other = DATA / 'desktop-model-transcription.json'
            history = DATA / 'desktop-settings-history.json'
            private_json(job, {'state': 'processing', 'completed': 2, 'queued': 4})
            private_json(status, {'status': 'downloading'})
            other.write_bytes(b'"unrecognised"')
            history.write_bytes(b'{"unexpected": "mapping"}')

            manager = JobManager()
            try:
                manager.claim()
                paused = manager.job()
                assert (paused['state'], paused['completed'], paused['queued']) == ('paused', 2, 4)
                assert read_json(status, {})['status'] == 'error'
            finally:
                manager.close()

            assert other.read_bytes() == b'"unrecognised"'
            assert read_json(history, []) == []
            assert read_json(history, None) == {'unexpected': 'mapping'}
            assert history.read_bytes() == b'{"unexpected": "mapping"}'
            private_json(history, [{'action': 'generated example'}])
            assert read_json(history, []) == [{'action': 'generated example'}]
        """)
