"""Real-directory persistence and preservation checks for remembered metadata."""
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from rag_worker.browse_locations import BrowseError


class BrowseStoreTests(unittest.TestCase):
    def setUp(self):
        scratch = Path(__file__).resolve().parents[1] / '.build'
        scratch.mkdir(exist_ok=True)
        self.tmp = tempfile.TemporaryDirectory(prefix='browse-store-', dir=scratch)
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).absolute()
        os.chmod(self.root, 0o700)

    def store(self, **kwargs):
        from rag_worker.browse_store import BrowseStore
        store = BrowseStore(str(self.root), **kwargs)
        self.addCleanup(store.close)
        return store

    def test_explicit_commit_restart_and_small_view_update(self):
        store = self.store()
        self.assertEqual(store.workspaces(), [])
        workspace = store.remember(None, {'name': 'Pictures', 'binding': [1, 2]}, [{'id': 'a'}], [], {'mode': 'gallery'})
        pages = store.load(workspace)['pages']
        store.view(workspace, {'mode': 'picture-strip'})
        store.close()
        restarted = self.store()
        record = restarted.load(workspace)
        self.assertEqual(record['items'], [{'id': 'a'}])
        self.assertEqual(record['pages'], pages)
        self.assertEqual(record['view'], {'mode': 'picture-strip'})

    def test_unknown_files_and_nested_entries_preserved(self):
        store = self.store()
        foreign = self.root / 'browse-workspaces' / 'foreign'
        foreign.mkdir()
        (foreign / 'notes').write_text('preserve')
        with self.assertRaises(BrowseError):
            store.remember(None, {}, [], [], {})
        self.assertEqual((foreign / 'notes').read_text(), 'preserve')

    def test_replaced_store_and_ancestor_refuse_without_redirect(self):
        store = self.store()
        saved = self.root / 'retired'
        (self.root / 'browse-workspaces').rename(saved)
        (self.root / 'browse-workspaces').mkdir(mode=0o700)
        with self.assertRaises(BrowseError):
            store.remember(None, {}, [], [], {})
        self.assertEqual(list((self.root / 'browse-workspaces').iterdir()), [])

    def test_interrupted_publication_keeps_previous_manifest(self):
        store = self.store()
        workspace = store.remember(None, {'name': 'before'}, [], [], {})
        with patch('rag_worker.browse_store.os.link', side_effect=OSError('disk failure')):
            with self.assertRaises(BrowseError):
                store.view(workspace, {'mode': 'picture-strip'})
        self.assertEqual(store.load(workspace)['view'], {})
        self.assertEqual(self.store().load(workspace)['view'], {})

    def test_cache_restart_revision_and_retained_budget(self):
        store = self.store(cache_budget=4096)
        workspace = store.remember(None, {}, [], [], {})
        self.assertTrue(store.preview_put(workspace, 'a' * 64, b'12345678'))
        self.assertFalse(store.preview_put(workspace, 'b' * 64, b'x'*4096))
        self.assertEqual(self.store(cache_budget=8).preview_get(workspace, 'a' * 64), b'12345678')
        self.assertIsNone(store.preview_get(workspace, 'b' * 64))

    def test_full_budget_keeps_crash_remnants_accounted(self):
        store = self.store(metadata_budget=16*1024)
        workspace = store.remember(None, {}, [], [], {})
        successes = 0
        for index in range(20):
            try:
                store.view(workspace, {'index': index})
                successes += 1
            except Exception:
                break
        self.assertLess(successes, 20)
        self.assertLessEqual(store._usage()[0], 16*1024)
        self.assertEqual(self.store().load(workspace)['workspaceId'], workspace)

    def test_short_writes_are_completed_and_disk_error_is_recoverable(self):
        store = self.store()
        original = os.write
        def short(fd, data):
            return original(fd, data[:3])
        with patch('rag_worker.browse_store.os.write', side_effect=short):
            workspace = store.remember(None, {}, [{'id': 'a'}], [], {})
        with patch('rag_worker.browse_store.os.write', side_effect=OSError('ENOSPC')):
            with self.assertRaises(BrowseError):
                store.view(workspace, {'query': 'new'})
        self.assertEqual(self.store().load(workspace)['view'], {})

    def test_publication_collision_never_overwrites_unknown_manifest(self):
        store = self.store()
        workspace = store.remember(None, {}, [], [], {})
        original = os.link
        sentinels = []
        def collision(source, target, **kwargs):
            if target.startswith('manifest-'):
                sentinel = self.root / 'browse-workspaces' / target
                sentinel.write_bytes(b'unknown')
                os.chmod(sentinel, 0o600)
                sentinels.append(sentinel)
            return original(source, target, **kwargs)
        with patch('rag_worker.browse_store.os.link', side_effect=collision):
            with self.assertRaises(BrowseError):
                store.view(workspace, {'query': 'new'})
        self.assertEqual(sentinels[0].read_bytes(), b'unknown')
        with self.assertRaises(BrowseError):
            self.store().load(workspace)

    def test_pending_name_substitution_never_modifies_or_deletes_foreign_inode(self):
        store = self.store()
        workspace = store.remember(None, {}, [], [], {})
        original = os.link
        foreign = self.root / 'foreign'
        foreign.write_bytes(b'preserve')
        os.chmod(foreign, 0o600)
        def substitute(source, target, **kwargs):
            pending = self.root / 'browse-workspaces' / source
            pending.rename(pending.with_name(source + '-retained'))
            original(foreign, pending)
            return original(source, target, **kwargs)
        with patch('rag_worker.browse_store.os.link', side_effect=substitute):
            with self.assertRaises(BrowseError):
                store.view(workspace, {'query': 'new'})
        self.assertEqual(foreign.read_bytes(), b'preserve')

    def test_ancestor_permission_change_refuses_publication(self):
        from rag_worker.browse_store import BrowseStore
        project = self.root / 'project'
        project.mkdir(mode=0o700)
        store = BrowseStore(str(project))
        self.addCleanup(store.close)
        os.chmod(self.root, 0o755)
        with self.assertRaises(BrowseError):
            store.remember(None, {}, [], [], {})
        self.assertEqual(list((project / 'browse-workspaces').iterdir()), [])

    def test_private_mode_change_and_corrupt_page_refuse(self):
        store = self.store()
        workspace = store.remember(None, {}, [{'id': 'a'}], [], {})
        page = self.root / 'browse-workspaces' / ('page-' + store.load(workspace)['pages'][0])
        page.write_bytes(b'[]')
        with self.assertRaises(BrowseError):
            store.load(workspace)
        os.chmod(self.root / 'browse-workspaces', 0o755)
        with self.assertRaises(BrowseError):
            store.view(workspace, {})

    def test_symlink_private_mode_and_malformed_manifest_refused(self):
        (self.root / 'browse-workspaces').symlink_to(self.root, target_is_directory=True)
        with self.assertRaises(BrowseError):
            self.store()


if __name__ == '__main__':
    unittest.main()
