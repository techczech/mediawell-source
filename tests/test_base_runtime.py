"""Base runtime export and missing-capability regressions; synthetic subprocess state."""
import importlib.util
import json
from pathlib import Path
import unittest
from tests import test_desktop_engine

ROOT = Path(__file__).resolve().parents[1]


class BaseRuntimeTests(unittest.TestCase):
    run_engine = test_desktop_engine.DesktopEngineTests.run_engine

    def test_local_roles_refuse_before_import_or_model_access(self):
        self.run_engine("""
from unittest.mock import patch
from rag_worker import desktop_inference as inference
from rag_worker.desktop_config import DesktopError
calls = [(inference.local_encode, (['synthetic'],)),
         (inference.local_transcribe, ('synthetic.wav',)),
         (inference.local_generate, ([], []))]
with patch('importlib.util.find_spec', return_value=None), patch.object(inference, 'model_path', side_effect=AssertionError('model access')):
    for operation, args in calls:
        try:
            operation(*args)
        except DesktopError as exc:
            assert 'processing packages are unavailable' in str(exc), str(exc)
        else:
            raise AssertionError('Missing role executed')
""")

    def test_readiness_includes_packages_even_when_models_exist(self):
        self.run_engine("""
from unittest.mock import patch
from rag_worker.desktop_inference import test_connection
from rag_worker.desktop_config import config
with patch('importlib.util.find_spec', return_value=None), patch('rag_worker.desktop_models.model_path', return_value='synthetic-model'):
    report = test_connection(config())
    assert not report['ok'], report
    assert all(not row['ready'] and 'processing packages are unavailable' in row['detail'] for row in report['roles'].values()), report
""")

    def test_processing_readiness_requires_packages_with_cached_models(self):
        self.run_engine("""
from unittest.mock import patch
from rag_worker.desktop_api import state
with database() as db:
    db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,source_name,has_audio,media_kind,width,height) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
               ('synthetic','Synthetic',str(DATA/'image.png'),'a'*64,None,0,'image.png',0,'image',1,1))
with patch('importlib.util.find_spec', return_value=None), patch('rag_worker.desktop_models.model_path', return_value='synthetic-model'):
    value = state()
    assert value['required_local_models'] == ['embedding'], value
    assert all(row['status'] == 'ready' for row in value['models']), value
    assert not value['processing_ready'], value
""")

    def test_export_is_locked_target_specific_and_shared_once(self):
        spec = importlib.util.spec_from_file_location('base_runtime', ROOT / 'desktop/tools/prepare-mediawell-base-runtime.py')
        tool = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(tool)
        manifest = tool.export_manifest()
        artifacts = {row['name']: row for row in manifest['artifacts']}
        base = manifest['groups']['base']['packages']
        self.assertTrue({'fastapi', 'numpy', 'pillow', 'huggingface-hub', 'webvtt-py'} <= set(base))
        self.assertFalse({'torch', 'transformers', 'mlx', 'mlx-vlm', 'librosa', 'python-multipart'} & set(base))
        self.assertNotIn('cuda-toolkit', artifacts)
        self.assertNotIn('colorama', artifacts)
        self.assertEqual(len(artifacts), len(manifest['artifacts']))
        self.assertEqual(set(artifacts['numpy']['groups']), set(manifest['groups']))
        for row in artifacts.values():
            self.assertEqual(len(row['sha256']), 64)
            self.assertTrue(row['filename'].endswith('.whl'))
            self.assertTrue(row['source'].startswith('https://files.pythonhosted.org/'))
        self.assertEqual(manifest, tool.export_manifest())
        self.assertEqual(json.loads((ROOT / 'desktop-runtime/manifest-mediawell-runtime-groups.json').read_text()), manifest)


if __name__ == '__main__':
    unittest.main()
