"""The reusable model cache counts as verified only against the published revision.

A synthetic two-file model in the Hugging Face cache layout under .build; the published
tree is injected (online, offline, or lacking a file). No network and no real cache."""
import hashlib
import importlib.util
import io
import json
import shutil
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('prepare_model_cache', ROOT / 'scripts/prepare_model_cache.py')
cache_tool = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cache_tool)

REPO, REVISION = 'synthetic/model', 'a' * 40
BIG, SMALL = b'synthetic weights' * 1000, b'{"synthetic": true}'


def git_sha1(data):
    return hashlib.sha1(f'blob {len(data)}\0'.encode() + data).hexdigest()


TREE = {'model.safetensors': ('sha256', hashlib.sha256(BIG).hexdigest(), len(BIG)), 'config.json': ('git-sha1', git_sha1(SMALL), len(SMALL))}
ROWS = {'generation': {'repo': REPO, 'revision': REVISION, 'licence': 'Apache-2.0', 'size_bytes': len(BIG) + len(SMALL) + 7,
                       'files': ['model.safetensors', 'config.json']}}


class ModelCacheTests(unittest.TestCase):
    def setUp(self):
        (ROOT / '.build').mkdir(exist_ok=True)
        self.cache = Path(tempfile.mkdtemp(prefix='model-cache-', dir=ROOT / '.build'))
        self.addCleanup(shutil.rmtree, self.cache, True)

    def place(self, name, data, blob=None):
        model = self.cache / 'hub' / ('models--' + REPO.replace('/', '--'))
        stored = model / 'blobs' / (blob or TREE[name][1])
        stored.parent.mkdir(parents=True, exist_ok=True)
        stored.write_bytes(data)
        link = model / 'snapshots' / REVISION / name
        link.parent.mkdir(parents=True, exist_ok=True)
        link.symlink_to(Path('../../blobs') / stored.name)

    def run_tool(self, fetch):
        with redirect_stdout(io.StringIO()):
            code = cache_tool.main(['--verify-only'], cache=self.cache, fetch=fetch, rows=ROWS)
        return code, json.loads((self.cache / 'provenance-model-cache.json').read_text())['models']['generation']

    online = staticmethod(lambda repo, revision: (dict(TREE), None))
    offline = staticmethod(lambda repo, revision: (None, 'URLError:'))

    def test_complete_published_files_verify_and_the_tree_is_saved_for_offline_reuse(self):
        self.place('model.safetensors', BIG)
        self.place('config.json', SMALL)
        code, entry = self.run_tool(self.online)
        self.assertEqual(code, 0)
        self.assertTrue(entry['complete'])
        self.assertFalse(entry['catalogue_display_size_matches'], 'display size is reported, not used as authority')
        code, entry = self.run_tool(self.offline)
        self.assertEqual(code, 0)
        self.assertIn('saved published revision tree', entry['authority'])

    def test_offline_without_a_saved_tree_is_unverified(self):
        self.place('model.safetensors', BIG)
        self.place('config.json', SMALL)
        code, entry = self.run_tool(self.offline)
        self.assertEqual(code, 1)
        self.assertIn('unverifiable', entry['authority'])

    def test_an_absent_pinned_file_fails(self):
        self.place('model.safetensors', BIG)
        code, entry = self.run_tool(self.online)
        self.assertEqual(code, 1)
        self.assertEqual(entry['files']['config.json']['problem'], 'absent')

    def test_self_consistent_bytes_of_another_revision_fail(self):
        other = b'other revision weights'
        self.place('model.safetensors', other, blob=hashlib.sha256(other).hexdigest())
        self.place('config.json', SMALL)
        code, entry = self.run_tool(self.online)
        self.assertEqual(code, 1)
        self.assertFalse(entry['files']['model.safetensors']['verified'])
        # And offline with the saved tree from an earlier good run.
        self.run_tool(self.online)
        code, _ = self.run_tool(self.offline)
        self.assertEqual(code, 1)

    def test_a_pinned_file_missing_from_the_published_revision_fails(self):
        self.place('model.safetensors', BIG)
        self.place('config.json', SMALL)
        code, entry = self.run_tool(lambda repo, revision: ({'model.safetensors': TREE['model.safetensors']}, None))
        self.assertEqual(code, 1)
        self.assertEqual(entry['files']['config.json']['problem'], 'no published entry for this revision')

    def test_a_published_tree_that_differs_from_its_saved_copy_fails(self):
        self.place('model.safetensors', BIG)
        self.place('config.json', SMALL)
        self.run_tool(self.online)
        changed = dict(TREE, **{'config.json': ('git-sha1', 'b' * 40, len(SMALL))})
        code, entry = self.run_tool(lambda repo, revision: (changed, None))
        self.assertEqual(code, 1)
        self.assertIn('differs from its saved copy', entry['authority'])


if __name__ == '__main__':
    unittest.main()
