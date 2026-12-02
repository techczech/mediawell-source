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
                try:
                    manager.claim()
                except TypeError as error:
                    assert 'unsupported operand type' in str(error), error
                else:
                    raise AssertionError('the malformed job did not stop recovery')
                assert job.read_bytes() == b'[]'
                assert model.read_bytes() == b'null'
            finally:
                manager.close()
        """)
