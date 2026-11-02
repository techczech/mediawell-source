"""Removing one of MultiWell's own models, in a made-up cache: only the pinned revision of the catalogue's own
repository goes, and nothing outside the cache or outside that repository is touched."""
import os
import pathlib
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))
from rag_worker import desktop_models as models  # noqa: E402
from rag_worker.desktop_config import DesktopError  # noqa: E402

ROW = models.CATALOGUE['embedding']


def planted(base, revision, blob='b', ref=None):
    """A snapshot with one file, linked to a blob of the repository, as the cache lays it out."""
    snapshot = base / 'snapshots' / revision
    snapshot.mkdir(parents=True, exist_ok=True)
    target = base / 'blobs' / (blob + revision[:6] if blob == 'b' else blob)
    target.parent.mkdir(exist_ok=True)
    target.write_bytes(b'12345')
    (snapshot / 'f.bin').symlink_to(os.path.relpath(target, snapshot))
    (base / 'refs').mkdir(exist_ok=True)
    (base / 'refs' / (ref or 'main')).write_text(revision)
    return target


class RemoveOwnModel(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = pathlib.Path(self.tmp.name)
        self.hub = self.root / 'hub'
        self.ours = self.hub / ('models--' + ROW['repo'].replace('/', '--'))
        (self.root / 'data').mkdir()
        self.was, models.DATA = models.DATA, self.root / 'data'
        self.addCleanup(lambda: setattr(models, 'DATA', self.was))

    def remove(self):
        return models.remove('embedding', cache_dir=str(self.hub))

    def left(self):
        return sorted(str(p.relative_to(self.root)) for p in self.root.rglob('*') if p.is_file() and p.parent.name != 'data')

    def test_only_the_pinned_revision_goes_and_its_ref(self):
        planted(self.ours, ROW['revision'])
        planted(self.ours, 'a' * 40, ref='other')
        planted(self.hub / 'models--someone--else', 'c' * 40)
        self.remove()
        names = self.left()
        self.assertFalse(any(ROW['revision'] in n for n in names))
        self.assertTrue(any('a' * 40 in n for n in names) and any('c' * 40 in n for n in names))
        self.assertFalse((self.ours / 'refs' / 'main').exists())
        self.assertTrue((self.ours / 'refs' / 'other').exists())
        self.assertTrue(self.ours.is_dir())
        self.assertIn('absent', (self.root / 'data' / 'desktop-model-embedding.json').read_text())

    def test_linked_blobs_or_refs_stop_it_before_anything_goes(self):
        for name in ('blobs', 'refs'):
            with self.subTest(name):
                planted(self.ours, ROW['revision'])
                real = self.ours / name
                moved = self.root / ('moved-' + name)
                real.rename(moved)
                real.symlink_to(moved)
                before = self.left()
                with self.assertRaises(DesktopError):
                    self.remove()
                self.assertEqual(before, self.left())
                real.unlink()
                moved.rename(real)

    def test_an_unreadable_folder_stops_it_before_anything_goes(self):
        planted(self.ours, ROW['revision'], blob='shared')
        hidden = self.ours / 'snapshots' / ('a' * 40) / 'nested'
        hidden.mkdir(parents=True)
        hidden.chmod(0)
        self.addCleanup(hidden.chmod, 0o700)
        before = self.left()
        with self.assertRaises(DesktopError):
            self.remove()
        self.assertEqual(before, self.left())

    def test_a_blob_another_revision_uses_is_kept(self):
        shared = planted(self.ours, ROW['revision'], blob='shared')
        planted(self.ours, 'a' * 40, blob='shared')
        self.remove()
        self.assertTrue(shared.exists())
        self.assertTrue((self.ours / 'snapshots' / ('a' * 40) / 'f.bin').exists())
        self.assertFalse((self.ours / 'snapshots' / ROW['revision']).exists())

    def test_a_link_out_of_the_cache_refuses_everything_and_leaves_the_outside_file(self):
        planted(self.ours, ROW['revision'])
        outside = self.root / 'precious.txt'
        outside.write_text('mine')
        (self.ours / 'snapshots' / ROW['revision'] / 'evil').symlink_to(outside)
        with self.assertRaises(DesktopError):
            self.remove()
        self.assertEqual(outside.read_text(), 'mine')
        self.assertTrue((self.ours / 'snapshots' / ROW['revision'] / 'f.bin').exists())

    def test_a_link_into_another_repository_is_refused(self):
        planted(self.ours, ROW['revision'])
        elsewhere = planted(self.hub / 'models--someone--else', 'c' * 40)
        (self.ours / 'snapshots' / ROW['revision'] / 'evil').symlink_to(elsewhere)
        with self.assertRaises(DesktopError):
            self.remove()
        self.assertTrue(elsewhere.exists())

    def test_a_mirror_with_the_same_revision_hash_is_untouched(self):
        planted(self.ours, ROW['revision'])
        mirror = planted(self.hub / 'models--mirror--embeddinggemma-2', ROW['revision'])
        self.remove()
        self.assertTrue(mirror.exists())
        self.assertTrue((self.hub / 'models--mirror--embeddinggemma-2' / 'snapshots' / ROW['revision'] / 'f.bin').exists())
        self.assertTrue((self.hub / 'models--mirror--embeddinggemma-2' / 'refs' / 'main').exists())


if __name__ == '__main__':
    unittest.main()
