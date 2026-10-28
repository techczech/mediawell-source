"""Metadata-only guided import regressions; synthetic sources only."""
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zipfile


class PreflightTests(unittest.TestCase):
    def test_metadata_only_counts_and_destination_space(self):
        from rag_worker.import_preflight import analyse_sources
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            (root / 'a.png').write_bytes(b'not decoded')
            (root / 'a.wav').write_bytes(b'not probed')
            (root / 'notes.txt').write_text('skip')
            (root / 'link.png').symlink_to(root / 'a.png')
            with patch('hashlib.sha256', side_effect=AssertionError('hashing')), patch('rag_worker.import_preflight.shutil.disk_usage', return_value=(100, 40, 60)) as disk:
                result = analyse_sources([str(root)], destination=root)
            self.assertEqual(result['counts'], dict(image=1, audio=1, video=0))
            self.assertEqual(result['logical_bytes'], 21)
            self.assertEqual(result['staging_bytes'], 0)
            self.assertEqual(result['available_bytes'], 60)
            self.assertEqual(result['unsupported'], 1)
            self.assertEqual(result['rejected'], 1)
            self.assertTrue(result['can_review'])
            disk.assert_called_once_with(root)
            self.assertFalse((root / 'imports').exists())

    def test_zip_metadata_safety_and_space(self):
        from rag_worker.import_preflight import analyse_sources
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve(); source = root / 'a.zip'
            with zipfile.ZipFile(source, 'w') as z:
                z.writestr('photo.png', b'12345'); z.writestr('text.txt', b'ab')
            with patch.object(zipfile.ZipFile, 'open', side_effect=AssertionError('extraction')), patch('rag_worker.import_preflight.shutil.disk_usage', return_value=(9, 8, 1)):
                result = analyse_sources([str(source)], destination=root)
            self.assertEqual(result['staging_bytes'], 5)
            self.assertFalse(result['can_review'])
            self.assertIn('space', ' '.join(x['reason'] for x in result['issues']))
            with zipfile.ZipFile(source, 'w') as z: z.writestr('../bad.png', b'abc')
            result = analyse_sources([str(source)], destination=root)
            self.assertFalse(result['can_review'])
            self.assertEqual(result['counts']['image'], 0)

    def test_bounds_and_no_following_links(self):
        from rag_worker.import_preflight import analyse_sources
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            for i in range(4): (root / f'{i}.png').write_bytes(b'x')
            with patch('rag_worker.import_preflight.MAX_FILES', 2):
                result = analyse_sources([str(root)], destination=root)
            self.assertFalse(result['complete']); self.assertFalse(result['can_review'])
            self.assertLessEqual(sum(result['counts'].values()), 3)
            self.assertLessEqual(len(result['issues']), 20)

    def test_unknown_space_refuses_zip_but_reference_can_review(self):
        from rag_worker.import_preflight import analyse_sources
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve(); image = root / 'a.png'; image.write_bytes(b'x')
            with patch('rag_worker.import_preflight.shutil.disk_usage', side_effect=OSError()):
                result = analyse_sources([str(image)], destination=root)
            self.assertIsNone(result['available_bytes']); self.assertTrue(result['can_review'])

    def test_no_media_reads_catalogue_writes_or_special_file_reads(self):
        from rag_worker.import_preflight import analyse_sources
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            (root/'x.mp4').write_bytes(b'not a video')
            os.mkfifo(root/'pipe.wav')
            with patch('rag_worker.desktop_import.probe', side_effect=AssertionError('probe')), patch('rag_worker.desktop_import.image_info', side_effect=AssertionError('decode')), patch('rag_worker.desktop_import.database', side_effect=AssertionError('catalogue')), patch('rag_worker.desktop_import.extract_standard_zip', side_effect=AssertionError('extract')), patch.object(Path, 'open', side_effect=AssertionError('media read')):
                result = analyse_sources([str(root)], destination=root)
            self.assertEqual(result['counts']['video'], 1)
            self.assertEqual(result['rejected'], 1)

    def test_zip_directory_is_bounded_before_materialisation(self):
        from rag_worker.import_preflight import analyse_sources
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve(); source = root/'x.zip'
            with zipfile.ZipFile(source, 'w') as z: z.writestr('x.wav', b'a')
            with patch('rag_worker.import_preflight.MAX_DIRECTORY_BYTES', 1), patch.object(zipfile, 'ZipFile', side_effect=AssertionError('unbounded directory')):
                result = analyse_sources([str(source)], destination=root)
            self.assertFalse(result['can_review'])
            self.assertEqual(result['rejected'], 1)

    def test_empty_unsupported_cancelled_and_unknown_zip_space(self):
        from rag_worker.import_preflight import analyse_sources
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            self.assertFalse(analyse_sources([str(root)], destination=root)['can_review'])
            (root/'notes.txt').write_text('nothing to import')
            result = analyse_sources([str(root)], destination=root)
            self.assertFalse(result['can_review']); self.assertEqual(result['unsupported'], 1)
            self.assertFalse(analyse_sources([str(root)], destination=root, cancelled=lambda: True)['complete'])
            source=root/'x.zip'
            with zipfile.ZipFile(source, 'w') as z: z.writestr('x.wav', b'a')
            with patch('rag_worker.import_preflight.shutil.disk_usage', side_effect=OSError()):
                self.assertFalse(analyse_sources([str(source)], destination=root)['can_review'])


if __name__ == '__main__': unittest.main()
