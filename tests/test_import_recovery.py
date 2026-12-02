"""Desktop startup and import recovery with synthetic extraction records."""
import unittest

import test_desktop_engine as engine_tests


class ImportRecoveryTests(unittest.TestCase):
    run_engine = engine_tests.DesktopEngineTests.run_engine

    def test_startup_refuses_a_non_object_extraction_manifest_on_main(self):
        self.run_engine("""
            from PIL import Image
            from rag_worker.desktop_import import EXTRACTION_MANIFEST
            from rag_worker.desktop_jobs import JobManager

            directory = DATA / 'imports' / '.extract-interrupted'
            directory.mkdir(parents=True)
            marker = directory / EXTRACTION_MANIFEST
            marker.write_bytes(b'[]')
            kept = directory / 'unclassified.png'
            kept.write_bytes(b'invented interrupted extraction bytes')
            picture = DATA / 'new.png'
            Image.new('RGB', (2, 2), 'blue').save(picture)
            original = picture.read_bytes()

            manager = JobManager()
            try:
                try:
                    manager.claim()
                except AttributeError as error:
                    assert "'list' object has no attribute 'get'" in str(error), error
                else:
                    raise AssertionError('Recovery unexpectedly accepted the saved extraction state')
                with database() as db:
                    assert db.execute('SELECT count(*) FROM recordings').fetchone()[0] == 0
            finally:
                manager.close()
            assert marker.read_bytes() == b'[]'
            assert kept.read_bytes() == b'invented interrupted extraction bytes'
            assert picture.read_bytes() == original
        """)
