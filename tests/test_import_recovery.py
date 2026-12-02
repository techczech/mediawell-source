"""Desktop startup and import recovery with synthetic extraction records."""
import unittest

import test_desktop_engine as engine_tests


class ImportRecoveryTests(unittest.TestCase):
    run_engine = engine_tests.DesktopEngineTests.run_engine

    def test_unrecognised_manifest_does_not_block_a_new_import(self):
        self.run_engine("""
            from PIL import Image
            from rag_worker.desktop_import import EXTRACTION_MANIFEST, import_sources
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
                manager.claim()
                preview = import_sources([str(picture)], preview=True)
                assert preview['imported'] == 1, preview
                result = import_sources([str(picture)], expected=preview)
                assert result['imported'] == 1, result
                with database() as db:
                    rows = db.execute('SELECT path, status FROM recordings').fetchall()
                    assert [tuple(row) for row in rows] == [(str(picture.resolve()), 'pending')]
            finally:
                manager.close()
            assert marker.read_bytes() == b'[]'
            assert kept.read_bytes() == b'invented interrupted extraction bytes'
            assert picture.read_bytes() == original
        """)

    def test_cleanup_distinguishes_referenced_copies_orphans_and_unknown_manifests(self):
        self.run_engine("""
            import zipfile
            from PIL import Image
            from rag_worker.desktop_import import EXTRACTION_MANIFEST, extract_standard_zip, import_sources
            from rag_worker.desktop_jobs import JobManager

            picture = DATA / 'picture.png'
            Image.new('RGB', (3, 3), 'purple').save(picture)
            original = picture.read_bytes()
            archive = DATA / 'import.zip'
            with zipfile.ZipFile(archive, 'w') as bundle:
                bundle.write(picture, 'gallery/picture.png')

            assert import_sources([str(archive)])['imported'] == 1
            with database() as db:
                referenced = Path(db.execute('SELECT path FROM recordings').fetchone()[0])

            orphan, = extract_standard_zip(archive)
            unknown = DATA / 'imports' / '.extract-unrecognised'
            unknown.mkdir()
            marker = unknown / EXTRACTION_MANIFEST
            marker.write_bytes(b'null')
            (unknown / 'keep.png').write_bytes(original)

            manager = JobManager()
            try:
                manager.claim()
            finally:
                manager.close()
            assert referenced.read_bytes() == original
            assert not orphan.exists()
            assert marker.read_bytes() == b'null'
            assert (unknown / 'keep.png').read_bytes() == original
            assert picture.read_bytes() == original
        """)

    def test_a_refused_marker_removal_does_not_abort_other_recovery_or_import(self):
        self.run_engine("""
            from PIL import Image
            from unittest.mock import patch
            from rag_worker.desktop_import import EXTRACTION_MANIFEST, import_sources
            from rag_worker.desktop_jobs import JobManager

            root = DATA / 'imports'
            blocked = root / '.extract-keep-marker'
            orphaned = root / '.extract-remove-orphan'
            for folder in (blocked, orphaned):
                folder.mkdir(parents=True)
            marker = blocked / EXTRACTION_MANIFEST
            raw = b'{"format":"archive-search-extraction/1","files":[]}'
            marker.write_bytes(raw)
            other_marker = orphaned / EXTRACTION_MANIFEST
            other_marker.write_bytes(b'{"format":"archive-search-extraction/1","files":["orphan.png"]}')
            orphan = orphaned / 'orphan.png'
            orphan.write_bytes(b'generated unreferenced import bytes')
            source = DATA / 'generated.png'
            Image.new('RGB', (2, 2), 'blue').save(source)
            before = source.read_bytes()
            unlink = Path.unlink

            def refuse_one_marker(path, *args, **kwargs):
                if path == marker:
                    raise PermissionError('fixture refuses marker removal')
                return unlink(path, *args, **kwargs)

            manager = JobManager()
            try:
                with patch.object(Path, 'unlink', refuse_one_marker):
                    manager.claim()
                    assert import_sources([str(source)])['imported'] == 1
            finally:
                manager.close()
            assert marker.read_bytes() == raw
            assert not orphan.exists() and not other_marker.exists()
            assert source.read_bytes() == before
        """)
