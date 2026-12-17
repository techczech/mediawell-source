"""Trusted browse access: root grants, opaque references and the checked source reader.

Synthetic folders only, created under the repository's owned .build/bt folder. Every
reader test instruments the descriptor seam (opens and reads) against an outside
sentinel's inode: unchanged sentinel bytes prove no write, not that nothing read it.
"""
import io
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import textwrap
import threading
import time
import unittest
from unittest.mock import patch

from tests.engine_test_tools import bundled_tool, require_tool

ROOT = Path(__file__).resolve().parents[1]
SCRATCH = ROOT / '.build' / 'bt'
BUNDLED_FFPROBE = bundled_tool('ffprobe')
HEX32 = re.compile(r'^[0-9a-f]{32}$')
HEX64 = re.compile(r'^[0-9a-f]{64}$')
SENTINEL = b'OUTSIDE-SENTINEL-' + b'x' * 64
# A minimal ISO media header (ftyp box) followed by padding. Its streams cannot be confirmed,
# so the original-byte reader refuses it; the read bounds are exercised with a real WAV.
CLIP = (b'\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isommp42').ljust(2048, b'\x00')


def wav_bytes(frames=1012):
    import wave
    out = io.BytesIO()
    with wave.open(out, 'wb') as writer:
        writer.setnchannels(1)
        writer.setsampwidth(2)
        writer.setframerate(8000)
        writer.writeframes(b'\x00\x01' * frames)
    return out.getvalue()  # 44-byte header + 2,024 bytes = 2,068 bytes


def scratch():
    SCRATCH.mkdir(parents=True, exist_ok=True, mode=0o700)
    return Path(tempfile.mkdtemp(prefix='b', dir=SCRATCH)).resolve()


def png(path, size=(8, 6), colour='red', mode='RGB'):
    from PIL import Image
    Image.new(mode, size, colour).save(path)


def identity(path):
    st = os.stat(path, follow_symlinks=False)
    return (st.st_dev, st.st_ino)


class Spy:
    """Records the inode of every descriptor the checked reader opens or reads."""

    def __init__(self):
        from rag_worker import source_handles
        self.module = source_handles
        self.opened, self.read = [], []
        self.real_open, self.real_pread = source_handles._openat, source_handles._pread

    def _open(self, name, flags, dir_fd):
        fd = self.real_open(name, flags, dir_fd)
        st = os.fstat(fd)
        self.opened.append((st.st_dev, st.st_ino))
        return fd

    def _pread(self, fd, size, offset):
        st = os.fstat(fd)
        self.read.append((st.st_dev, st.st_ino))
        return self.real_pread(fd, size, offset)

    def __enter__(self):
        self.patches = [patch.object(self.module, '_openat', self._open), patch.object(self.module, '_pread', self._pread)]
        for item in self.patches:
            item.start()
        return self

    def __exit__(self, *exc):
        for item in self.patches:
            item.stop()

    def touched(self, ident):
        return ident in self.opened or ident in self.read


class BrowseFixture(unittest.TestCase):
    def setUp(self):
        self.base = scratch()
        self.addCleanup(shutil.rmtree, self.base, ignore_errors=True)
        self.outside = self.base / 'outside'
        self.outside.mkdir()
        self.sentinel = self.outside / 'photo.png'
        self.sentinel.write_bytes(SENTINEL)
        self.sentinel_id = identity(self.sentinel)
        self.outside_id = identity(self.outside)
        self.root = self.base / 'granted'
        (self.root / 'album').mkdir(parents=True)
        png(self.root / 'top.png')
        png(self.root / 'album' / 'photo.png', colour='blue')
        (self.root / 'notes.txt').write_text('Plain notes about the album.\n', encoding='utf-8')
        (self.root / 'clip.mp4').write_bytes(CLIP)
        (self.root / 'page.html').write_text('<script>alert(1)</script>')
        self.cache = self.base / 'data' / 'browse-cache'
        from rag_worker.browse_locations import LocationRegistry
        from rag_worker.browse_sources import BrowseSources
        self.registry = LocationRegistry()
        self.addCleanup(self.registry.close)
        self.sources = BrowseSources(self.registry)

    def grant(self, root=None):
        root = root or self.root
        st = os.stat(root)
        return self.registry.grant(str(root), str(st.st_dev), str(st.st_ino))

    def complete(self, location_id, timeout=10):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            state = self.registry.state(location_id)
            if state['discovery'] in ('complete', 'failed', 'stopped'):
                return state
            time.sleep(0.01)
        self.fail('Discovery did not settle')

    def items(self, location_id):
        found, cursor = [], None
        while True:
            page = self.registry.page(location_id, cursor, 250)
            found += page['items']
            cursor = page['cursor']
            if cursor is None or not page['items']:
                return found

    def by_name(self, location_id):
        return {item['name']: item for item in self.items(location_id)}

    def assert_sentinel_safe(self, spy):
        self.assertFalse(spy.touched(self.sentinel_id), 'checked reader opened or read the outside sentinel')
        self.assertNotIn(self.outside_id, spy.opened, 'checked reader opened the outside folder')
        self.assertEqual(self.sentinel.read_bytes(), SENTINEL)


class GrantTests(BrowseFixture):
    def test_grant_binds_real_root_identity_and_refuses_links(self):
        from rag_worker.browse_locations import BrowseError
        state = self.grant()
        self.assertRegex(state['locationId'], HEX32)
        self.assertRegex(state['engineEpoch'], HEX32)
        self.assertEqual(state['name'], 'granted')
        self.assertNotIn(str(self.base), json.dumps(state).replace(state.get('displayPath', ''), ''))
        link = self.base / 'link-root'
        link.symlink_to(self.root)
        st = os.stat(self.root)
        for value in (str(link), str(self.root) + '/', str(self.root) + '/../granted', 'relative/path', str(self.root / 'top.png'), '/'):
            with self.assertRaises(BrowseError, msg=value):
                self.registry.grant(value, str(st.st_dev), str(st.st_ino))
        # A symbolic link anywhere in the chain is refused, not only at the leaf.
        linked_parent = self.base / 'parent-link'
        linked_parent.symlink_to(self.base)
        with self.assertRaises(BrowseError):
            self.registry.grant(str(linked_parent / 'granted'), str(st.st_dev), str(st.st_ino))
        # Identity observed by main must match the folder the engine opens.
        with self.assertRaises(BrowseError):
            self.registry.grant(str(self.root), str(st.st_dev), str(st.st_ino + 1))

    def test_vault_pool_is_separate_and_keeps_every_grant_rule(self):
        from rag_worker.browse_api import GrantRequest
        from rag_worker.browse_locations import BrowseError, LocationRegistry, MAX_VAULT_LOCATIONS
        from pydantic import ValidationError
        self.assertEqual(MAX_VAULT_LOCATIONS, 64)
        operations = iter(f'{number:032x}' for number in range(1, 100))
        vault = lambda: {'pool': 'vault', 'operation': next(operations)}
        registry = LocationRegistry(max_locations=1, max_vault_locations=2, import_root=str(self.base))
        self.addCleanup(registry.close)
        folders = [self.base / name for name in ('one', 'two', 'three', 'four')]
        for folder in folders:
            folder.mkdir()
        ids = [(str(folder), str(os.stat(folder).st_dev), str(os.stat(folder).st_ino)) for folder in folders]
        window = registry.grant(*ids[0])
        with self.assertRaises(BrowseError):
            registry.grant(*ids[1])
        first = registry.grant(*ids[1], **vault())
        registry.grant(*ids[2], **vault())
        with self.assertRaises(BrowseError):
            registry.grant(*ids[3], **vault())
        # Releasing a vault grant frees the vault pool and not the window's.
        registry.revoke(first['locationId'])
        registry.grant(*ids[3], **vault())
        with self.assertRaises(BrowseError):
            registry.grant(*ids[1])
        registry.revoke(window['locationId'])
        registry.grant(*ids[1])
        # The pool changes how many, never which: identity, links and the teaching root still bind.
        vaults = LocationRegistry(import_root=str(self.root))
        self.addCleanup(vaults.close)
        st = os.stat(self.root)
        link = self.base / 'vault-link'
        link.symlink_to(self.root)
        with self.assertRaises(BrowseError):
            vaults.grant(str(self.root), str(st.st_dev), str(st.st_ino + 1), **vault())
        with self.assertRaises(BrowseError):
            vaults.grant(str(link), str(st.st_dev), str(st.st_ino), **vault())
        outside = os.stat(self.outside)
        with self.assertRaises(BrowseError):
            vaults.grant(str(self.outside), str(outside.st_dev), str(outside.st_ino), **vault())
        with self.assertRaises(BrowseError):
            vaults.grant(str(self.root), str(st.st_dev), str(st.st_ino), pool='anything')
        with self.assertRaises(ValidationError):
            GrantRequest(path='/a/b', device='1', inode='2', pool='anything')

    def test_vault_grant_operations_are_one_use_and_cancellable(self):
        from rag_worker import browse_locations
        from rag_worker.browse_locations import BrowseError, LocationRegistry, MAX_CANCELLED_GRANTS
        registry = LocationRegistry()
        self.addCleanup(registry.close)
        st = os.stat(self.root)
        root = (str(self.root), str(st.st_dev), str(st.st_ino))
        first, second, third = 'a' * 32, 'b' * 32, 'c' * 32
        # The id belongs to the vault pool: required there, refused for the window, and well formed.
        for bad in ({'pool': 'vault'}, {'operation': first}, {'pool': 'vault', 'operation': 'A' * 32},
                    {'pool': 'vault', 'operation': first + '\n'}, {'pool': 'vault', 'operation': 7}):
            with self.assertRaises(BrowseError) as refused:
                registry.grant(*root, **bad)
            self.assertEqual(refused.exception.status, 422)
        # A cancel for an admitted grant revokes it, and that id cannot be used again.
        location = registry.grant(*root, pool='vault', operation=first)['locationId']
        with self.assertRaises(BrowseError):
            registry.grant(*root, pool='vault', operation=first)
        self.assertEqual(registry.cancel_grant(first), location)
        with self.assertRaises(BrowseError):
            registry.state(location)
        self.assertIsNone(registry.cancel_grant(first))
        # A cancel that gets there first: the grant arriving late is refused.
        registry.cancel_grant(second)
        with self.assertRaises(BrowseError) as refused:
            registry.grant(*root, pool='vault', operation=second)
        self.assertEqual(refused.exception.status, 409)
        # A cancel while the folder is being bound: refused at admission, and the descriptor closed.
        bindings = []
        real = browse_locations.RootBinding

        def binding(*args):
            bindings.append(real(*args))
            registry.cancel_grant(third)
            return bindings[-1]

        with patch.object(browse_locations, 'RootBinding', binding), patch.object(real, 'close', autospec=True, side_effect=real.close) as closed:
            with self.assertRaises(BrowseError):
                registry.grant(*root, pool='vault', operation=third)
        closed.assert_called_once_with(bindings[0])
        self.assertEqual(registry._locations, {})
        # A cancel never reaches a window grant, and the set stays bounded, oldest forgotten first.
        window = registry.grant(*root)['locationId']
        self.assertIsNone(registry.cancel_grant('d' * 32))
        self.assertEqual(registry.state(window)['locationId'], window)
        for number in range(MAX_CANCELLED_GRANTS + 10):
            registry.cancel_grant(f'{number:032x}')
        self.assertEqual(len(registry._cancelled), MAX_CANCELLED_GRANTS)
        self.assertNotIn(first, registry._cancelled)
        with self.assertRaises(BrowseError):
            registry.cancel_grant('not an id')

    def stalled_bindings(self, registry):
        """Runs vault grants whose binding waits on `resume`; `start` returns once it has stalled."""
        from rag_worker import browse_locations
        from rag_worker.browse_locations import BrowseError
        st = os.stat(self.root)
        real = browse_locations.RootBinding
        stalled, resume, closed, outcomes = threading.Semaphore(0), threading.Event(), [], {}
        self.addCleanup(resume.set)

        def binding(*args):
            stalled.release()
            resume.wait(30)
            made = real(*args)
            original = made.close
            made.close = lambda: (closed.append(made), original())[1]
            return made

        def run(operation):
            try:
                outcomes[operation] = registry.grant(str(self.root), str(st.st_dev), str(st.st_ino), pool='vault', operation=operation)
            except BrowseError as error:
                outcomes[operation] = error

        def start(operation):
            thread = threading.Thread(target=run, args=(operation,), daemon=True)
            thread.start()
            self.assertTrue(stalled.acquire(timeout=10))
            return thread

        patcher = patch.object(browse_locations, 'RootBinding', binding)
        patcher.start()
        self.addCleanup(patcher.stop)
        return start, resume, closed, outcomes

    def test_cancelled_binding_is_refused_after_any_number_of_later_cancels(self):
        from rag_worker.browse_locations import LocationRegistry, MAX_CANCELLED_GRANTS
        registry = LocationRegistry()
        self.addCleanup(registry.close)
        start, resume, closed, outcomes = self.stalled_bindings(registry)
        stuck = 'e' * 32
        thread = start(stuck)
        registry.cancel_grant(stuck)
        for number in range(MAX_CANCELLED_GRANTS + 10):
            registry.cancel_grant(f'{number:032x}')
        self.assertEqual(len(registry._cancelled), MAX_CANCELLED_GRANTS)
        self.assertNotIn(stuck, registry._cancelled)
        resume.set()
        thread.join(10)
        self.assertFalse(thread.is_alive())
        self.assertEqual(outcomes[stuck].status, 409)
        self.assertEqual(outcomes[stuck].detail, 'The operation was cancelled.')
        self.assertEqual(len(closed), 1)
        self.assertEqual(registry._locations, {})
        # Finished, the mark moves to the history as any late cancel's would.
        self.assertEqual(registry._binding, {})
        self.assertIn(stuck, registry._cancelled)

    def test_bindings_in_flight_are_bounded_and_a_cancel_frees_no_place(self):
        from rag_worker import browse_locations
        from rag_worker.browse_locations import BrowseError, LocationRegistry, MAX_BINDING_GRANTS
        registry = LocationRegistry()
        self.addCleanup(registry.close)
        start, resume, _closed, outcomes = self.stalled_bindings(registry)
        st = os.stat(self.root)
        root = (str(self.root), str(st.st_dev), str(st.st_ino))
        operations = [f'{number:032x}' for number in range(MAX_BINDING_GRANTS)]
        threads = [start(operation) for operation in operations]
        registry.cancel_grant(operations[0])

        def refused(operation):
            with self.assertRaises(BrowseError) as caught:
                registry.grant(*root, pool='vault', operation=operation)
            return caught.exception.status

        self.assertEqual(refused('f' * 32), 429)
        # One-use holds in flight too: a repeat neither binds nor ends the first one's tracking.
        self.assertEqual(refused(operations[1]), 409)
        self.assertIn(operations[1], registry._binding)
        resume.set()
        for thread in threads:
            thread.join(10)
            self.assertFalse(thread.is_alive())
        self.assertEqual(outcomes[operations[0]].status, 409)
        self.assertEqual(sum(isinstance(outcome, dict) for outcome in outcomes.values()), MAX_BINDING_GRANTS - 1)
        self.assertEqual(registry._binding, {})
        # Places are back, whichever way each grant ended.
        self.assertRegex(registry.grant(*root, pool='vault', operation='f' * 32)['locationId'], HEX32)
        # A binding that fails ends too.
        with patch.object(browse_locations, 'RootBinding', side_effect=browse_locations.SourceRefused('unavailable')):
            self.assertEqual(refused('9' * 32), 409)
        self.assertEqual(registry._binding, {})

    def test_teaching_registry_confines_grants_to_seed_root(self):
        from rag_worker.browse_locations import BrowseError, LocationRegistry
        registry = LocationRegistry(import_root=str(self.root / 'album'))
        self.addCleanup(registry.close)
        album = os.stat(self.root / 'album')
        self.assertRegex(registry.grant(str(self.root / 'album'), str(album.st_dev), str(album.st_ino))['locationId'], HEX32)
        for other in (self.root, self.outside):
            st = os.stat(other)
            with self.assertRaises(BrowseError):
                registry.grant(str(other), str(st.st_dev), str(st.st_ino))


class DiscoveryTests(BrowseFixture):
    def test_discovery_is_metadata_only_and_skips_links_and_special_files(self):
        (self.root / 'leaf-link.png').symlink_to(self.sentinel)
        (self.root / 'dir-link').symlink_to(self.outside)
        os.mkfifo(self.root / 'pipe.png')
        (self.root / '.DS_Store').write_bytes(b'hidden')
        blocked = AssertionError('discovery must not hash, decode, probe or write the catalogue')
        with Spy() as spy, patch('hashlib.sha256', side_effect=blocked), patch('hashlib.file_digest', side_effect=blocked), \
                patch('PIL.Image.open', side_effect=blocked), patch('subprocess.Popen', side_effect=blocked), \
                patch('sqlite3.connect', side_effect=blocked):
            state = self.grant()
            final = self.complete(state['locationId'])
        self.assertEqual(final['discovery'], 'complete')
        self.assertTrue(final['inventoryComplete'])
        items = self.by_name(state['locationId'])
        self.assertEqual(set(items), {'top.png', 'photo.png', 'notes.txt', 'clip.mp4', 'page.html'})
        self.assertEqual(final['foundCount'], 5)
        self.assertGreaterEqual(final['skipped'], 3)
        kinds = {name: item['kind'] for name, item in items.items()}
        self.assertEqual(kinds, {'top.png': 'image', 'photo.png': 'image', 'notes.txt': 'text', 'clip.mp4': 'video', 'page.html': 'document'})
        self.assertEqual(items['photo.png']['folder'], 'album')
        for item in items.values():
            self.assertRegex(item['itemId'], HEX32)
            self.assertRegex(item['revision'], HEX64)
            self.assertIsNone(item['width'])
            self.assertIsNone(item['duration'])
            self.assertIsNone(item['catalogueId'])
            self.assertEqual(item['availability'], 'available')
            self.assertNotIn(str(self.base), json.dumps(item))
        self.assertEqual(len({item['itemId'] for item in items.values()}), 5)
        # Discovery opens directories only: no regular file was opened or read.
        self.assertFalse(spy.read)
        self.assert_sentinel_safe(spy)
        self.assertFalse(self.cache.exists())

    def test_pages_are_bounded_and_cursors_belong_to_their_location(self):
        from rag_worker.browse_locations import BrowseError
        for index in range(30):
            (self.root / f'n{index:02}.png').write_bytes(b'x')
        first = self.grant()
        self.complete(first['locationId'])
        page = self.registry.page(first['locationId'], None, 7)
        self.assertEqual(len(page['items']), 7)
        self.assertRegex(page['cursor'], r'^[0-9a-f]{40}$')
        rest = self.items(first['locationId'])
        self.assertEqual(len(rest), 35)
        second = self.grant(self.root / 'album')
        self.complete(second['locationId'])
        for bad in (page['cursor'][:-1] + ('0' if page['cursor'][-1] != '0' else '1'), 'zz', 'f' * 40):
            with self.assertRaises(BrowseError):
                self.registry.page(first['locationId'], bad, 10)
        with self.assertRaises(BrowseError):
            self.registry.page(second['locationId'], page['cursor'], 10)
        for limit in (0, 251, -1):
            with self.assertRaises(BrowseError):
                self.registry.page(first['locationId'], None, limit)

    def test_pages_stay_within_the_response_budget_for_deep_long_names(self):
        from rag_worker.browse_locations import PAGE_BYTES
        # 24 nested folders of 200 control characters (six JSON bytes each): every item's
        # folder alone is about 29 KB of JSON, so 250 items would be about 7 MB unbounded.
        # The tree is deeper than PATH_MAX, so it is built with directory descriptors.
        fd = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY)
        try:
            for level in range(24):
                name = '\u0001' * 200 + f'{level:02}'
                os.mkdir(name, dir_fd=fd)
                child = os.open(name, os.O_RDONLY | os.O_DIRECTORY, dir_fd=fd)
                os.close(fd)
                fd = child
            for index in range(250):
                os.close(os.open(f'{index:03}.png', os.O_WRONLY | os.O_CREAT, 0o600, dir_fd=fd))
        finally:
            os.close(fd)
        location = self.grant()['locationId']
        self.complete(location)
        pages, seen, cursor = 0, [], None
        while True:
            page = self.registry.page(location, cursor, 250)
            encoded = json.dumps(page, ensure_ascii=False, separators=(',', ':')).encode()
            self.assertLessEqual(len(encoded), PAGE_BYTES + 64 * 1024)
            self.assertLess(len(encoded), 4 * 1024 * 1024)
            seen += page['items']
            pages += 1
            cursor = page['cursor']
            if cursor is None:
                break
        self.assertGreater(pages, 1)
        self.assertEqual(len({item['itemId'] for item in seen}), 255)

    def test_stop_retains_partial_inventory_and_resume_continues(self):
        for folder in range(12):
            directory = self.root / f'f{folder:02}'
            directory.mkdir()
            for index in range(5):
                (directory / f'{index}.jpg').write_bytes(b'j')
        from rag_worker import browse_locations
        real_scandir = browse_locations.os.scandir
        gate, entered, calls = threading.Event(), threading.Event(), []

        def slow_scandir(fd):
            calls.append(fd)
            if len(calls) == 4:
                entered.set()
                gate.wait(10)
            return real_scandir(fd)

        with patch.object(browse_locations.os, 'scandir', slow_scandir):
            state = self.grant()
            self.assertTrue(entered.wait(5))
            stopping = self.registry.stop(state['locationId'])
            self.assertEqual(stopping['discovery'], 'stopping')
            self.assertFalse(stopping['inventoryComplete'])
            gate.set()
            stopped = self.complete(state['locationId'])
        self.assertEqual(stopped['discovery'], 'stopped')
        self.assertFalse(stopped['inventoryComplete'])
        partial = self.items(state['locationId'])
        self.assertLess(len(partial), 65)
        self.registry.resume(state['locationId'])
        done = self.complete(state['locationId'])
        self.assertEqual(done['discovery'], 'complete')
        everything = self.items(state['locationId'])
        self.assertEqual(len(everything), 65)
        self.assertEqual(len({item['itemId'] for item in everything}), 65)
        # Previously issued rows keep their identities and order.
        self.assertEqual([item['itemId'] for item in everything[:len(partial)]], [item['itemId'] for item in partial])

    def test_close_does_not_wait_for_a_blocked_filesystem_call(self):
        from rag_worker import browse_locations
        from rag_worker.browse_locations import BrowseError
        release = threading.Event()
        self.addCleanup(release.set)
        real_scandir = browse_locations.os.scandir

        def stuck(fd):
            release.wait(30)
            return real_scandir(fd)

        with patch.object(browse_locations.os, 'scandir', stuck):
            state = self.grant()
            time.sleep(0.05)
            started = time.monotonic()
            self.registry.close(timeout=0.3)
            self.assertLess(time.monotonic() - started, 2)
        with self.assertRaises(BrowseError):
            self.registry.state(state['locationId'])
        with self.assertRaises(BrowseError):
            self.grant()


class ReaderTests(BrowseFixture):
    def setUp(self):
        super().setUp()
        self.location = self.grant()['locationId']
        self.complete(self.location)
        self.found = self.by_name(self.location)

    def ref(self, name):
        item = self.found[name]
        return item['locationId'], item['itemId'], item['revision']

    def refused(self, call, *args):
        from rag_worker.browse_locations import BrowseError
        with self.assertRaises(BrowseError) as caught:
            call(*args)
        return caught.exception

    def test_forged_expired_and_cross_location_references_refuse(self):
        location, item, revision = self.ref('top.png')
        self.assertEqual(self.sources.inspect(location, item, revision)['availability'], 'available')
        other = self.grant(self.root / 'album')['locationId']
        self.complete(other)
        for args in ((location, '0' * 32, revision), (location, item, '0' * 64), (other, item, revision),
                     ('f' * 32, item, revision), (location, item.upper(), revision), (location, '../top.png', revision)):
            self.refused(self.sources.preview, *args)
            self.refused(self.sources.read, *args, 0, 16)
        self.registry.revoke(location)
        self.refused(self.sources.inspect, location, item, revision)

    def test_leaf_and_ancestor_swaps_refuse_without_touching_the_sentinel(self):
        location, item, revision = self.ref('photo.png')
        album = self.root / 'album'
        with Spy() as spy:
            # Leaf replaced by a symbolic link to the outside sentinel.
            (album / 'photo.png').unlink()
            (album / 'photo.png').symlink_to(self.sentinel)
            self.refused(self.sources.preview, location, item, revision)
            self.refused(self.sources.read, location, item, revision, 0, 64)
            self.assertEqual(self.sources.inspect(location, item, revision)['availability'], 'unreadable')
            # Leaf replaced by an outside regular file renamed into its place.
            (album / 'photo.png').unlink()
            self.sentinel.rename(album / 'photo.png')
            self.refused(self.sources.preview, location, item, revision)
            self.refused(self.sources.read, location, item, revision, 0, 64)
            self.assertEqual(self.sources.inspect(location, item, revision)['availability'], 'changed')
            (album / 'photo.png').rename(self.sentinel)
            # Ancestor replaced by a link to an outside folder holding the same name.
            shutil.rmtree(album)
            album.symlink_to(self.outside)
            self.refused(self.sources.preview, location, item, revision)
            # Ancestor replaced by a real outside folder moved into place.
            album.unlink()
            self.outside.rename(album)
            self.refused(self.sources.preview, location, item, revision)
            self.refused(self.sources.read, location, item, revision, 0, 64)
            self.assertEqual(self.sources.inspect(location, item, revision)['availability'], 'changed')
            album.rename(self.outside)
        self.assert_sentinel_safe(spy)

    def test_fifo_substitution_refuses_without_blocking(self):
        location, item, revision = self.ref('top.png')
        (self.root / 'top.png').unlink()
        os.mkfifo(self.root / 'top.png')
        outcome = {}

        def attempt():
            from rag_worker.browse_locations import BrowseError
            try:
                self.sources.read(location, item, revision, 0, 16)
            except BrowseError as error:
                outcome['refused'] = error.status

        worker = threading.Thread(target=attempt, daemon=True)
        worker.start()
        worker.join(5)
        self.assertFalse(worker.is_alive(), 'reader blocked on a FIFO')
        self.assertIn('refused', outcome)

    def test_replaced_or_linked_root_refuses(self):
        location, item, revision = self.ref('top.png')
        with Spy() as spy:
            moved = self.base / 'moved-away'
            self.root.rename(moved)
            self.root.mkdir()
            png(self.root / 'top.png')
            self.refused(self.sources.preview, location, item, revision)
            shutil.rmtree(self.root)
            self.root.symlink_to(self.outside)
            self.refused(self.sources.preview, location, item, revision)
            self.root.unlink()
            moved.rename(self.root)
            # The original folder back in place is readable again.
            self.assertEqual(self.sources.preview(location, item, revision)[1], 'image/jpeg')
        self.assert_sentinel_safe(spy)

    def test_changed_file_refuses_and_never_serves_a_stale_preview(self):
        location, item, revision = self.ref('top.png')
        first, mime = self.sources.preview(location, item, revision)
        self.assertEqual(mime, 'image/jpeg')
        time.sleep(0.01)
        png(self.root / 'top.png', size=(9, 9), colour='green')
        error = self.refused(self.sources.preview, location, item, revision)
        self.assertEqual(error.status, 409)
        self.assertEqual(self.sources.inspect(location, item, revision)['availability'], 'changed')
        (self.root / 'top.png').unlink()
        self.assertEqual(self.sources.inspect(location, item, revision)['availability'], 'missing')

    def test_read_and_text_are_bounded_and_kind_checked(self):
        from rag_worker import browse_sources
        tone = wav_bytes()
        (self.root / 'tone.wav').write_bytes(tone)
        listed = self.grant()['locationId']
        self.complete(listed)
        self.found = self.by_name(listed)
        location, item, revision = self.ref('tone.wav')
        chunk = self.sources.read(location, item, revision, 0, 1000)
        self.assertEqual(chunk['length'], 1000)
        self.assertFalse(chunk['eof'])
        self.assertEqual(chunk['mime'], 'audio/wav')
        import base64
        self.assertEqual(base64.b64decode(chunk['data']), tone[:1000])
        tail = self.sources.read(location, item, revision, 2020, 1000)
        self.assertEqual(tail['length'], 48)
        self.assertTrue(tail['eof'])
        self.assertEqual(self.refused(self.sources.read, location, item, revision, 0, browse_sources.READ_MAX_BYTES + 1).status, 413)
        self.refused(self.sources.read, location, item, revision, -1, 10)
        text = self.sources.text(*self.ref('notes.txt'))
        self.assertEqual(text['text'], 'Plain notes about the album.\n')
        self.assertEqual(text['mime'], 'text/plain')
        for name in ('page.html', 'clip.mp4'):
            self.assertEqual(self.refused(self.sources.text, *self.ref(name)).status, 415)
        # Text and HTML are read as bytes, labelled by what they are (never executed); a video named as itself is checked as before.
        self.assertEqual(self.sources.read(*self.ref('notes.txt'), 0, 10)['mime'], 'text/plain')
        self.assertEqual(self.sources.read(*self.ref('page.html'), 0, 10)['mime'], 'text/html')
        self.assertEqual(self.refused(self.sources.read, *self.ref('clip.mp4'), 0, 10).status, 415)
        self.assertEqual(self.refused(self.sources.preview, *self.ref('clip.mp4')).status, 415)

    def test_a_pdf_is_read_through_the_checked_reader_and_other_documents_are_not(self):
        import base64
        pdf = b'%PDF-1.7\n' + b'made up ' * 200
        papers = self.root / 'papers'
        papers.mkdir()
        (papers / 'Essay.PDF').write_bytes(pdf)
        (papers / 'old offset.pdf').write_bytes(b'junk before the header\n' + pdf)
        (papers / 'page.pdf').write_bytes(b'<!doctype html><script>alert(1)</script>')
        (papers / 'slides.pptx').write_bytes(pdf)
        location = self.grant(papers)['locationId']
        self.complete(location)
        self.found = self.by_name(location)
        chunk = self.sources.read(*self.ref('Essay.PDF'), 9, 16)
        self.assertEqual((chunk['mime'], base64.b64decode(chunk['data'])), ('application/pdf', pdf[9:25]))
        self.assertEqual(self.sources.read(*self.ref('old offset.pdf'), 0, 8)['mime'], 'application/pdf')
        refused = self.refused(self.sources.read, *self.ref('page.pdf'), 0, 10)
        self.assertEqual((refused.status, refused.detail), (415, 'This file is not a PDF, so MultiWell does not read it.'))
        self.assertEqual(self.refused(self.sources.read, *self.ref('slides.pptx'), 0, 10).status, 415)
        self.assertEqual(self.refused(self.sources.content, *self.ref('Essay.PDF'), 0, 10).status, 415)
        self.assertEqual(self.refused(self.sources.text, *self.ref('Essay.PDF')).status, 415)

    def test_text_refuses_invalid_encoding_and_oversize(self):
        from rag_worker import browse_sources
        (self.root / 'bad.srt').write_bytes(b'1\n00:00:01,000 --> 00:00:02,000\n\xff\xfe\n')
        (self.root / 'big.md').write_text('a' * (browse_sources.TEXT_MAX_BYTES + 1))
        location = self.grant()['locationId']
        self.complete(location)
        found = self.by_name(location)
        for name in ('bad.srt', 'big.md'):
            item = found[name]
            self.refused(self.sources.text, item['locationId'], item['itemId'], item['revision'])


class PreviewTests(BrowseFixture):
    def preview_of(self, name, maker):
        maker(self.root / name)
        location = self.grant()['locationId']
        self.complete(location)
        item = self.by_name(location)[name]
        return item, self.sources.preview(item['locationId'], item['itemId'], item['revision'])

    def test_orientation_transparency_and_bounds(self):
        from PIL import Image

        def rotated(path):
            image = Image.new('RGB', (40, 20), 'red')
            exif = Image.Exif()
            exif[0x0112] = 6
            image.save(path, exif=exif)

        _, (data, mime) = self.preview_of('rotated.jpg', rotated)
        with Image.open(io.BytesIO(data)) as result:
            self.assertEqual((result.format, result.size), ('JPEG', (20, 40)))
        _, (data, _) = self.preview_of('clear.png', lambda path: png(path, (10, 10), (0, 0, 0, 0), 'RGBA'))
        with Image.open(io.BytesIO(data)) as result:
            self.assertGreater(min(result.convert('RGB').getpixel((5, 5))), 245)
        item, (data, _) = self.preview_of('wide.png', lambda path: png(path, (3000, 1000), 'navy'))
        with Image.open(io.BytesIO(data)) as result:
            self.assertEqual(max(result.size), 1024)
        from rag_worker import browse_sources
        self.assertLessEqual(len(data), browse_sources.PREVIEW_MAX_BYTES)
        inspected = self.sources.inspect(item['locationId'], item['itemId'], item['revision'])
        self.assertEqual((inspected['width'], inspected['height'], inspected['previewState']), (3000, 1000, 'available'))

    def heic_pair(self):
        """A HEIC and a HEIF made by sips from a JPEG whose EXIF says to turn it a quarter, as a phone's."""
        from PIL import Image
        made = self.base / 'made'
        made.mkdir()
        image = Image.new('RGB', (40, 20), 'red')
        exif = Image.Exif()
        exif[0x0112] = 6
        image.save(made / 'r.jpg', exif=exif)
        subprocess.run(['/usr/bin/sips', '-s', 'format', 'heic', str(made / 'r.jpg'), '--out', str(made / 'r.heic')], check=True, capture_output=True)
        data = (made / 'r.heic').read_bytes()
        shutil.rmtree(made)
        for name in ('phone.HEIC', 'phone.heif'):
            (self.root / name).write_bytes(data)
        return data

    @unittest.skipUnless(os.path.isfile('/usr/bin/sips'), 'needs macOS sips')
    def test_iphone_pictures_are_listed_as_pictures_and_previewed_as_jpeg(self):
        from PIL import Image
        data = self.heic_pair()
        with patch('rag_worker.storage.DATA', self.base):
            location = self.grant()['locationId']
            self.complete(location)
            found = self.by_name(location)
            for name in ('phone.HEIC', 'phone.heif'):
                item = found[name]
                self.assertEqual((item['kind'], item['previewState']), ('image', 'not-prepared'))
                preview, mime = self.sources.preview(item['locationId'], item['itemId'], item['revision'])
                with Image.open(io.BytesIO(preview)) as result:
                    self.assertEqual((mime, result.format, result.size), ('image/jpeg', 'JPEG', (20, 40)), 'turned as the phone said')
                inspected = self.sources.inspect(item['locationId'], item['itemId'], item['revision'])
                self.assertEqual((inspected['width'], inspected['height'], inspected['previewState']), (20, 40, 'available'))
                self.assertEqual((self.root / name).read_bytes(), data)
        self.assertEqual(list(self.base.glob('.convert-*')), [], 'the private copies are removed')

    def test_without_sips_iphone_pictures_are_listed_and_their_previews_fail_plainly(self):
        from rag_worker import task_models
        from rag_worker.browse_locations import BrowseError
        from rag_worker.vault_record import kind_for
        for name in ('phone.HEIC', 'phone.heif'):
            (self.root / name).write_bytes(b'\x00\x00\x00\x18ftypheic')
        with patch.object(task_models, 'SIPS', str(self.base / 'no-sips')), patch('rag_worker.storage.DATA', self.base):
            location = self.grant()['locationId']
            self.complete(location)
            found = self.by_name(location)
            for name in ('phone.HEIC', 'phone.heif'):
                item = found[name]
                self.assertEqual((item['kind'], item['previewState']), ('image', 'not-prepared'), 'a picture is a picture, with or without sips')
                with self.assertRaises(BrowseError) as caught:
                    self.sources.preview(item['locationId'], item['itemId'], item['revision'])
                self.assertEqual((caught.exception.status, caught.exception.detail), (422, 'This picture could not be previewed. Its original is unchanged.'))
                self.assertEqual(self.sources.inspect(item['locationId'], item['itemId'], item['revision'])['previewState'], 'failed')
            self.assertEqual((kind_for('a.heic'), kind_for('a.heif')), ('image', 'image'))

    def test_decompression_bomb_and_unsupported_raster_refuse(self):
        from rag_worker.browse_locations import BrowseError
        from PIL import Image
        Image.new('1', (8000, 6000)).save(self.root / 'bomb.png')
        (self.root / 'fake.png').write_bytes(b'not an image at all')
        location = self.grant()['locationId']
        self.complete(location)
        found = self.by_name(location)
        for name in ('bomb.png', 'fake.png'):
            item = found[name]
            with self.assertRaises(BrowseError):
                self.sources.preview(item['locationId'], item['itemId'], item['revision'])
            self.assertEqual(self.sources.inspect(item['locationId'], item['itemId'], item['revision'])['previewState'], 'failed')

    def test_cache_is_in_memory_bounded_and_leaves_disk_cache_folders_alone(self):
        from rag_worker.browse_sources import BrowseSources
        for index in range(4):
            png(self.root / f'c{index}.png', (300, 300), (index * 40, 0, 0))
        location = self.grant()['locationId']
        self.complete(location)
        items = [item for name, item in self.by_name(location).items() if re.fullmatch(r'c\d\.png', name)]
        self.cache.mkdir(parents=True, mode=0o700)
        foreign = self.cache / ('p-' + 'f' * 64 + '.jpg')
        foreign.write_bytes(b'not owned by the preview cache')
        sources = BrowseSources(self.registry, budget=3000)
        for item in items:
            data, _ = sources.preview(item['locationId'], item['itemId'], item['revision'])
            self.assertNotEqual(data, foreign.read_bytes())
            self.assertLessEqual(sources.cache.stats()['bytes'], 3000)
        self.assertGreater(sources.cache.stats()['entries'], 0)
        self.assertEqual(sorted(entry.name for entry in self.cache.iterdir()), [foreign.name])
        self.assertEqual(foreign.read_bytes(), b'not owned by the preview cache')
        sources.close()
        self.assertEqual(sorted(entry.name for entry in self.cache.iterdir()), [foreign.name])

    def test_symlinked_cache_folder_is_never_written(self):
        from rag_worker.browse_sources import BrowseSources
        self.cache.parent.mkdir(parents=True)
        self.cache.symlink_to(self.outside)
        sources = BrowseSources(self.registry)
        location = self.grant()['locationId']
        self.complete(location)
        item = self.by_name(location)['top.png']
        data, mime = sources.preview(item['locationId'], item['itemId'], item['revision'])
        self.assertEqual(mime, 'image/jpeg')
        self.assertEqual(sorted(entry.name for entry in self.outside.iterdir()), ['photo.png'])


class ProbeCacheTests(BrowseFixture):
    """The positive-probe LRU in BrowseSources and the probe_media cleanup."""
    MP4 = 'mov,mp4,m4a,3gp,3g2,mj2'

    def setUp(self):
        super().setUp()
        from rag_worker.browse_sources import BrowseSources
        self.fake = self.base / 'bin'
        self.fake.mkdir()
        self.ffprobe = self.fake / 'ffprobe'
        self.ffprobe.write_text('#!/bin/sh\nsleep 30\n')
        self.ffprobe.chmod(0o755)
        self.sources = BrowseSources(self.registry, ffprobe=str(self.ffprobe))
        (self.root / 'disguised.mp4').write_bytes(CLIP + b'x')
        (self.root / 'second.mp4').write_bytes(CLIP + b'yy')
        self.location = self.grant()['locationId']
        self.complete(self.location)
        self.found = self.by_name(self.location)

    def ref(self, name):
        item = self.found[name]
        return item['locationId'], item['itemId'], item['revision']

    def probing(self, result=None, error=None):
        calls = []

        def fake(handle, ffprobe, **kwargs):
            calls.append(1)
            if error is not None:
                raise error
            return dict(result or {'duration': 1.0, 'format': self.MP4, 'has_video': True, 'has_audio': False})
        return calls, patch('rag_worker.browse_sources.probe_media', fake)

    def refused_status(self, *args):
        from rag_worker.browse_locations import BrowseError
        with self.assertRaises(BrowseError) as caught:
            self.sources.content(*args)
        return caught.exception.status

    def test_unchanged_revision_probes_once_across_range_offsets(self):
        calls, patched = self.probing()
        with patched:
            for first in (0, 16, 512, 1024):
                data, mime, start, size = self.sources.content(*self.ref('clip.mp4'), first, first + 7)
                self.assertEqual((mime, start), ('video/mp4', first))
            self.assertEqual(len(calls), 1)
            self.sources.read(*self.ref('clip.mp4'), 0, 8)
            self.assertEqual(len(calls), 1)
            self.sources.close()
            self.sources.content(*self.ref('clip.mp4'), 0, 7)
            self.assertEqual(len(calls), 2)

    def test_cached_result_is_a_copy(self):
        calls, patched = self.probing()
        with patched:
            self.sources.content(*self.ref('clip.mp4'), 0, 7)
            probe = self.sources._probe(*self.registry.resolve(*self.ref('clip.mp4')))
            with self.registry.open_source(*self.ref('clip.mp4')) as handle:
                first = probe(handle)
                probe.accept(first)
                first['has_video'] = False
                self.assertTrue(probe(handle)['has_video'])
            self.assertEqual(len(calls), 1)

    def test_modified_or_revoked_item_is_not_served_from_the_cache(self):
        from rag_worker.browse_locations import BrowseError
        calls, patched = self.probing()
        with patched:
            self.sources.content(*self.ref('clip.mp4'), 0, 7)
            self.sources.content(*self.ref('clip.mp4'), 8, 15)
            self.assertEqual(len(calls), 1)
            (self.root / 'clip.mp4').write_bytes(CLIP[:-1] + b'y')
            with self.assertRaises(BrowseError):
                self.sources.content(*self.ref('clip.mp4'), 0, 7)  # stale revision refused
            self.assertEqual(len(calls), 1)
            self.registry.revoke(self.location)
            with self.assertRaises(BrowseError):
                self.sources.content(*self.ref('disguised.mp4'), 0, 7)
            self.assertEqual(len(calls), 1)

    def test_same_revision_with_other_head_is_reprobed(self):
        calls, patched = self.probing()
        with patched:
            self.sources.content(*self.ref('clip.mp4'), 0, 7)
            probe = self.sources._probe(*self.registry.resolve(*self.ref('clip.mp4')))
            with self.registry.open_source(*self.ref('clip.mp4')) as handle:
                probe.accept(probe(handle))
                self.assertEqual(len(calls), 1)
                handle.read = lambda offset, length: b'different head'
                probe(handle)
            self.assertEqual(len(calls), 2)

    def test_negative_results_are_never_cached(self):
        from rag_worker.source_handles import SourceRefused
        calls, patched = self.probing(error=SourceRefused('unsupported'))
        with patched:
            for first in (0, 16, 64):
                self.assertEqual(self.refused_status(*self.ref('disguised.mp4'), first, first + 7), 415)
            self.assertEqual(len(calls), 3)
        wrong = {'duration': 1.0, 'format': 'matroska,webm', 'has_video': True, 'has_audio': False}
        calls, patched = self.probing(result=wrong)
        with patched:
            for first in (0, 16, 64):
                self.assertEqual(self.refused_status(*self.ref('disguised.mp4'), first, first + 7), 415)
            self.assertEqual(len(calls), 3)
        audio_only = {'duration': 1.0, 'format': self.MP4, 'has_video': False, 'has_audio': True}
        calls, patched = self.probing(result=audio_only)
        with patched:
            for first in (0, 16, 64):
                self.assertEqual(self.refused_status(*self.ref('disguised.mp4'), first, first + 7), 415)
            self.assertEqual(len(calls), 3)

    def test_cache_hit_needs_no_probe_slot(self):
        from rag_worker.browse_sources import PROBE_SLOTS
        calls, patched = self.probing()
        with patched:
            self.sources.content(*self.ref('clip.mp4'), 0, 7)
            held = [self.sources._probes.acquire() for _ in range(PROBE_SLOTS)]
            try:
                data, mime, start, size = self.sources.content(*self.ref('clip.mp4'), 8, 15)
                self.assertEqual(mime, 'video/mp4')
            finally:
                for _ in held:
                    self.sources._probes.release()
            self.assertEqual(len(calls), 1)

    def test_cache_is_bounded(self):
        from rag_worker import browse_sources
        calls, patched = self.probing()
        with patched, patch.object(browse_sources, 'PROBE_CACHE_ENTRIES', 1):
            self.sources.content(*self.ref('clip.mp4'), 0, 7)
            self.sources.content(*self.ref('second.mp4'), 0, 7)
            self.assertEqual(len(self.sources._probe_cache), 1)
            self.sources.content(*self.ref('clip.mp4'), 0, 7)  # evicted: probed again
        self.assertEqual(len(calls), 3)

    def test_probe_cleanup_when_cancelled_raises(self):
        from rag_worker import source_handles
        launched = []
        real_popen = source_handles.subprocess.Popen

        def recording(*args, **kwargs):
            process = real_popen(*args, **kwargs)
            launched.append(process)
            return process

        def explode():
            raise RuntimeError('boom')

        with self.registry.open_source(*self.ref('clip.mp4')) as handle:
            before = set(os.listdir('/dev/fd'))
            with patch.object(source_handles.subprocess, 'Popen', recording):
                with self.assertRaises(RuntimeError):
                    source_handles.probe_media(handle, str(self.ffprobe), cancelled=explode)
            self.assertEqual(len(launched), 1)
            process = launched[0]
            self.assertIsNotNone(process.poll(), 'ffprobe was not reaped')
            self.assertTrue(process.stdout.closed)
            with self.assertRaises(ProcessLookupError):
                os.killpg(process.pid, 0)
            self.assertEqual(set(os.listdir('/dev/fd')) - before, set())


class SourceHandleTests(BrowseFixture):
    def handle_for(self, name):
        location = self.grant()['locationId']
        self.complete(location)
        item = self.by_name(location)[name]
        return self.registry.open_source(item['locationId'], item['itemId'], item['revision'])

    def test_hashing_and_image_decoding_consume_the_bound_descriptor(self):
        import hashlib
        expected = hashlib.sha256((self.root / 'top.png').read_bytes()).hexdigest()
        with Spy() as spy:
            with self.handle_for('top.png') as handle:
                (self.root / 'top.png').unlink()
                (self.root / 'top.png').symlink_to(self.sentinel)
                self.assertEqual(handle.sha256(), expected)
                from PIL import Image
                with Image.open(io.BytesIO(handle.read_all(1024 * 1024))) as image:
                    self.assertEqual(image.size, (8, 6))
        self.assert_sentinel_safe(spy)

    def test_cancelled_hash_stops(self):
        from rag_worker.source_handles import SourceRefused
        with self.handle_for('clip.mp4') as handle:
            with self.assertRaises(SourceRefused):
                handle.sha256(cancelled=lambda: True)

    def test_bundled_ffprobe_reads_only_the_bound_descriptor(self):
        require_tool(self, 'bundled ffprobe', BUNDLED_FFPROBE)
        from rag_worker import source_handles
        from rag_worker.source_handles import SourceRefused, probe_media
        fixture = Path(__file__).resolve().parents[1] / 'desktop' / 'teaching-example' / 'synthetic-lighthouse-walkthrough.mp4'
        shutil.copyfile(fixture, self.root / 'walk.mp4')
        shutil.copyfile(Path(__file__).resolve().parents[1] / 'desktop' / 'teaching-example' / 'synthetic-harbour-briefing.m4a', self.outside / 'audio.m4a')
        (self.root / 'list.mp4').write_text(f"ffconcat version 1.0\nfile {self.outside / 'audio.m4a'}\n")
        launched = []
        real_popen = source_handles.subprocess.Popen

        def recording(args, **kwargs):
            launched.append((list(args), kwargs.get('pass_fds')))
            return real_popen(args, **kwargs)

        with patch.object(source_handles.subprocess, 'Popen', recording):
            with self.handle_for('walk.mp4') as handle:
                (self.root / 'walk.mp4').unlink()
                (self.root / 'walk.mp4').symlink_to(self.outside / 'audio.m4a')
                result = probe_media(handle, str(BUNDLED_FFPROBE))
            self.assertTrue(result['has_video'])
            self.assertEqual(result['format'], 'mov,mp4,m4a,3gp,3g2,mj2')
            self.assertGreater(result['duration'], 0)
            with self.handle_for('list.mp4') as handle:
                with self.assertRaises(SourceRefused):
                    probe_media(handle, str(BUNDLED_FFPROBE))
        for args, fds in launched:
            self.assertEqual(args[0], str(BUNDLED_FFPROBE))
            self.assertIn('fd:', args)
            self.assertEqual(args[args.index('-protocol_whitelist') + 1], 'fd')
            self.assertIn('-format_whitelist', args)
            self.assertFalse([value for value in args[1:] if '/' in value], 'a filesystem path reached ffprobe')
            self.assertEqual(len(fds), 1)

    def test_probe_refuses_without_a_bundled_tool(self):
        from rag_worker.source_handles import SourceRefused, probe_media
        with self.handle_for('clip.mp4') as handle:
            for tool in ('', 'ffprobe', str(self.root / 'missing-ffprobe')):
                with self.assertRaises(SourceRefused):
                    probe_media(handle, tool)


ENGINE_PREAMBLE = '''
import json, os, sys
from pathlib import Path
from fastapi.testclient import TestClient
from rag_worker.storage import initialise
initialise()
from rag_worker.api import app
client = TestClient(app, base_url='http://127.0.0.1:19876')
AUTH = {'Authorization': 'Bearer synthetic-launch-token', 'Origin': 'http://127.0.0.1:19876', 'Host': '127.0.0.1:19876'}
CONTROL = os.environ.get('TEST_CONTROL', '')
seen = []
def record(response):
    seen.append(response.text + json.dumps(dict(response.headers)))
    return response
def grant(path, capability=CONTROL, headers=None):
    st = os.stat(path)
    extra = dict(AUTH, **({'X-MediaWell-Browse-Control': capability} if capability is not None else {}), **(headers or {}))
    return record(client.post('/api/browse-control/grant', json={'path': str(path), 'device': str(st.st_dev), 'inode': str(st.st_ino)}, headers=extra))
def get(route, **params):
    return record(client.get(route, params=params, headers=AUTH))
def settle(location):
    import time
    for _ in range(500):
        state = get(f'/api/browse/locations/{location}').json()
        if state['discovery'] in ('complete', 'failed', 'stopped'):
            return state
        time.sleep(0.01)
    raise AssertionError('discovery did not settle')
'''


class EngineRouteTests(unittest.TestCase):
    CONTROL = 'c' * 16 + '0123456789abcdef' * 3

    def run_engine(self, body, *, control=CONTROL, extra=None, data=None):
        base = scratch()
        self.addCleanup(shutil.rmtree, base, ignore_errors=True)
        (base / 'data').mkdir(mode=0o700, exist_ok=True)
        (base / 'granted' / 'inner').mkdir(parents=True)
        png(base / 'granted' / 'a.png')
        png(base / 'granted' / 'inner' / 'b.png')
        (base / 'outside').mkdir()
        (base / 'outside' / 'secret.png').write_bytes(SENTINEL)
        env = {key: value for key, value in os.environ.items() if not key.startswith('SESSION_SEARCH_')}
        env.update(SESSION_SEARCH_DESKTOP='1', SESSION_SEARCH_DATA=str(data or base / 'data'), SESSION_SEARCH_PORT='19876',
                   SESSION_SEARCH_TOKEN='synthetic-launch-token', SESSION_SEARCH_VERSION='test-version',
                   HF_HOME=str(base / 'models'), PYTHONPATH=os.pathsep.join(filter(None, [str(ROOT), str(ROOT / 'tests'), os.environ.get('PYTHONPATH', '')])), PYTHONDONTWRITEBYTECODE='1',
                   TEST_BASE=str(base), TEST_CONTROL=control if control is not None else '')
        if control is not None:
            env['SESSION_SEARCH_BROWSE_CONTROL'] = control
        env.update(extra or {})
        result = subprocess.run([sys.executable, '-B', '-c', ENGINE_PREAMBLE + textwrap.dedent(body)], cwd=ROOT, env=env,
                                text=True, capture_output=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return base, result.stdout

    def test_conversion_routes_answer_at_once_and_a_vault_grant_names_its_record(self):
        self.run_engine('''
            import time
            base = Path(os.environ['TEST_BASE'])
            granted = base / 'granted'
            (granted / 'deck.ppt').write_bytes(b'not a presentation')
            (granted / 'odd.pages').write_bytes(b'PK')
            folder = base / 'record'
            folder.mkdir()
            control = dict(AUTH, **{'X-MediaWell-Browse-Control': CONTROL})
            st, place = os.stat(granted), os.stat(folder)
            answer = client.post('/api/browse-control/grant', headers=control, json={'path': str(granted), 'device': str(st.st_dev), 'inode': str(st.st_ino), 'pool': 'vault', 'operationId': 'd' * 32,
                                 'vault': {'id': 'e' * 32, 'folder': 'f' * 32, 'record': {'path': str(folder), 'device': str(place.st_dev), 'inode': str(place.st_ino)}}})
            assert answer.status_code == 200, answer.text
            location = answer.json()['locationId']
            settle(location)
            rows = {row['name']: row for row in get(f'/api/browse/locations/{location}/items').json()['items']}
            ask = lambda row: client.post(f"/api/browse/items/{location}/{row['itemId']}/prepare", params={'revision': row['revision']}, headers=AUTH, json={})
            assert ask(rows['odd.pages']).status_code == 415
            assert client.post(f"/api/browse/items/{location}/{rows['deck.ppt']['itemId']}/prepare", params={'revision': rows['deck.ppt']['revision']}, json={}).status_code in (401, 403)
            first = ask(rows['deck.ppt'])
            assert first.status_code == 200 and first.json()['state'] in ('preparing', 'failed'), first.text
            for _ in range(500):
                answer = ask(rows['deck.ppt']).json()
                if answer['state'] != 'preparing':
                    break
                time.sleep(.01)
            assert answer['state'] == 'failed' and 'not the kind of document' in answer['message'], answer
            read = get(f"/api/browse/items/{location}/{rows['deck.ppt']['itemId']}/derived", revision=rows['deck.ppt']['revision'], output='pdf', offset=0, length=10)
            assert read.status_code == 409, read.text
            assert get(f"/api/browse/items/{location}/{rows['deck.ppt']['itemId']}/derived", revision=rows['deck.ppt']['revision'], output='other', offset=0, length=10).status_code == 422
            moved = client.post('/api/browse-control/vault-record', headers=AUTH, json={'vaultId': 'e' * 32, 'record': {'path': str(folder), 'device': '1', 'inode': '2'}})
            assert moved.status_code == 403
            moved = client.post('/api/browse-control/vault-record', headers=control, json={'vaultId': 'e' * 32, 'record': {'path': str(folder), 'device': '1', 'inode': '2'}})
            assert moved.status_code == 200, moved.text
            # A conversion that will not stop: the revoke fails, and goes on failing, until it has ended.
            from rag_worker import browse_api, document_derived
            document_derived._STOP_WAIT = 0.05
            job = document_derived._Job('k', location, 'i', 'r')
            browse_api.conversions._running = job
            revoke = lambda: client.post('/api/browse-control/revoke', headers=control, json={'locationId': location}).status_code
            assert revoke() == 503
            assert revoke() == 503, 'asking again is not a release'
            job.done.set()
            browse_api.conversions._running = None
            assert revoke() == 404
            # The same for a cancelled grant.
            answer = client.post('/api/browse-control/grant', headers=control, json={'path': str(granted), 'device': str(st.st_dev), 'inode': str(st.st_ino), 'pool': 'vault', 'operationId': 'a' * 32})
            location = answer.json()['locationId']
            job = document_derived._Job('k', location, 'i', 'r')
            browse_api.conversions._running = job
            cancel = lambda: client.post('/api/browse-control/cancel', headers=control, json={'operationId': 'a' * 32}).status_code
            assert cancel() == 503
            assert cancel() == 503
            job.done.set()
            browse_api.conversions._running = None
            assert cancel() == 200
        ''')

    def test_grant_requires_the_main_only_control_capability(self):
        self.run_engine('''
            base = Path(os.environ['TEST_BASE'])
            assert 'SESSION_SEARCH_BROWSE_CONTROL' not in os.environ, 'capability left in the engine environment'
            import subprocess
            child = subprocess.run([sys.executable, '-c', 'import os;print(os.environ.get("SESSION_SEARCH_BROWSE_CONTROL",""))'], capture_output=True, text=True)
            assert child.stdout.strip() == '', 'capability inherited by an engine child process'
            # Ordinary engine authentication alone, a wrong capability, or no authentication: refused.
            assert grant(base / 'granted', capability=None).status_code == 403
            assert grant(base / 'granted', capability='0' * 64).status_code == 403
            assert record(client.post('/api/browse-control/grant', json={'path': str(base / 'granted'), 'device': '1', 'inode': '1'},
                                      headers={'X-MediaWell-Browse-Control': CONTROL, 'Host': '127.0.0.1:19876'})).status_code == 401
            # A renderer-style path or extra field on any browse route is refused.
            assert grant(base / 'granted', headers={}).status_code == 200
            for route in ('/api/browse/locations', '/api/browse/open', '/api/browse/grant'):
                assert record(client.post(route, json={'path': str(base / 'outside')}, headers=AUTH)).status_code in (404, 405)
            bad = record(client.post('/api/browse-control/grant', json={'path': str(base / 'granted'), 'device': '1', 'inode': '1', 'root': '/'},
                                     headers=dict(AUTH, **{'X-MediaWell-Browse-Control': CONTROL})))
            assert bad.status_code == 422, bad.status_code
            response = grant(base / 'granted')
            assert response.status_code == 200, response.text
            location = response.json()['locationId']
            state = settle(location)
            assert state['foundCount'] == 2 and state['inventoryComplete'], state
            page = get(f'/api/browse/locations/{location}/items', limit=250).json()
            names = sorted(item['name'] for item in page['items'])
            assert names == ['a.png', 'b.png'], names
            item = next(item for item in page['items'] if item['name'] == 'a.png')
            preview = get(f"/api/browse/items/{location}/{item['itemId']}/preview", revision=item['revision'])
            assert preview.status_code == 200 and preview.headers['content-type'] == 'image/jpeg' and len(preview.content) <= 512 * 1024
            read = get(f"/api/browse/items/{location}/{item['itemId']}/read", revision=item['revision'], offset=0, length=1048576)
            assert read.status_code == 200 and read.json()['eof'] is True, read.text
            assert get(f"/api/browse/items/{location}/{item['itemId']}/read", revision=item['revision'], offset=0, length=1048577).status_code == 422
            assert get(f"/api/browse/locations/{location}/items", limit=251).status_code == 422
            for forged in ('0' * 32, 'A' * 32, '..%2F..%2Foutside'):
                assert get(f"/api/browse/items/{location}/{forged}", revision=item['revision']).status_code in (404, 422)
            assert get(f"/api/browse/items/{location}/{item['itemId']}", revision='0' * 64).status_code == 409
            # Revocation through the control group only.
            assert record(client.post('/api/browse-control/revoke', json={'locationId': location}, headers=AUTH)).status_code == 403
            assert record(client.post('/api/browse-control/revoke', json={'locationId': location}, headers=dict(AUTH, **{'X-MediaWell-Browse-Control': CONTROL}))).status_code == 200
            assert get(f'/api/browse/locations/{location}').status_code == 404
            # Engine origin, launch token and control capability never appear in any response.
            text = '\\n'.join(seen)
            for secret in ('synthetic-launch-token', CONTROL, 'http://127.0.0.1:19876', str(base / 'outside')):
                assert secret not in text, secret
            print('ok')
        ''')

    def test_vault_grant_cancel_needs_the_control_capability(self):
        self.run_engine('''
            base = Path(os.environ['TEST_BASE'])
            st = os.stat(base / 'granted')
            control = dict(AUTH, **{'X-MediaWell-Browse-Control': CONTROL})
            operation = 'a' * 32
            body = {'path': str(base / 'granted'), 'device': str(st.st_dev), 'inode': str(st.st_ino)}
            post = lambda route, value, headers=control: record(client.post(f'/api/browse-control/{route}', json=value, headers=headers))
            assert post('grant', dict(body, pool='vault')).status_code == 422
            assert post('grant', dict(body, operationId=operation)).status_code == 422
            assert post('grant', dict(body, pool='vault', operationId='A' * 32)).status_code == 422
            response = post('grant', dict(body, pool='vault', operationId=operation))
            assert response.status_code == 200, response.text
            location = response.json()['locationId']
            # Ordinary engine authentication alone does not cancel, and the grant survives.
            assert post('cancel', {'operationId': operation}, AUTH).status_code == 403
            assert post('cancel', {'operationId': operation}, dict(AUTH, **{'X-MediaWell-Browse-Control': '0' * 64})).status_code == 403
            assert post('cancel', {'operationId': operation, 'extra': 1}).status_code == 422
            assert get(f'/api/browse/locations/{location}').status_code == 200
            answer = post('cancel', {'operationId': operation})
            assert answer.status_code == 200 and answer.json() == {'operationId': operation, 'cancelled': True}, answer.text
            assert get(f'/api/browse/locations/{location}').status_code == 404
            late = 'b' * 32
            assert post('cancel', {'operationId': late}).status_code == 200
            assert post('grant', dict(body, pool='vault', operationId=late)).status_code == 409
            print('ok')
        ''')

    def test_engine_without_capability_refuses_grants_but_keeps_its_routes(self):
        self.run_engine('''
            base = Path(os.environ['TEST_BASE'])
            for capability in (None, '', 'c' * 64):
                assert grant(base / 'granted', capability=capability).status_code == 403
            assert get('/api/recordings').status_code == 200
            assert get('/api/desktop/state').status_code == 200
        ''', control=None)
        self.run_engine('''
            base = Path(os.environ['TEST_BASE'])
            assert grant(base / 'granted', capability='not-hex').status_code == 403
            assert 'SESSION_SEARCH_BROWSE_CONTROL' not in os.environ
        ''', control='not-hex')

    def test_teaching_engine_confines_grants_to_its_seed_folder(self):
        base = scratch()
        self.addCleanup(shutil.rmtree, base, ignore_errors=True)
        seed = base / 'seed'
        seed.mkdir()
        png(seed / 'example.png')
        self.run_engine(f'''
            base = Path(os.environ['TEST_BASE'])
            assert grant(base / 'granted').status_code == 409
            assert grant(base / 'outside').status_code == 409
            response = grant(Path({str(seed)!r}))
            assert response.status_code == 200, response.text
            assert settle(response.json()['locationId'])['foundCount'] == 1
        ''', extra={'SESSION_SEARCH_IMPORT_ROOT': str(seed)})

    def test_engine_restart_revokes_every_grant(self):
        shared = scratch()
        self.addCleanup(shutil.rmtree, shared, ignore_errors=True)
        (shared / 'data').mkdir(mode=0o700)
        _, first = self.run_engine('''
            base = Path(os.environ['TEST_BASE'])
            location = grant(base / 'granted').json()['locationId']
            settle(location)
            item = get(f'/api/browse/locations/{location}/items').json()['items'][0]
            print(json.dumps(dict(location=location, item=item['itemId'], revision=item['revision'])))
        ''', data=shared / 'data')
        issued = json.loads(first.strip().splitlines()[-1])
        self.run_engine(f'''
            issued = {issued!r}
            assert get(f"/api/browse/locations/{{issued['location']}}").status_code == 404
            assert get(f"/api/browse/items/{{issued['location']}}/{{issued['item']}}/preview", revision=issued['revision']).status_code == 404
        ''', data=shared / 'data')

    def test_existing_catalogue_media_routes_still_resolve_only_catalogue_ids(self):
        self.run_engine('''
            base = Path(os.environ['TEST_BASE'])
            location = grant(base / 'granted').json()['locationId']
            settle(location)
            item = get(f'/api/browse/locations/{location}/items').json()['items'][0]
            for route in (f"/api/media/{item['itemId']}", f"/api/images/{item['itemId']}", f"/api/recordings/{item['itemId']}/source"):
                assert get(route).status_code == 404, route
        ''')


def picture(fmt, **options):
    import io
    from PIL import Image
    out = io.BytesIO()
    Image.new('RGB', (12, 9), 'teal').save(out, format=fmt, **options)
    return out.getvalue()



class ContentValidationTests(BrowseFixture):
    REFUSED = {
        'html.png': b'<!doctype html><script>alert(1)</script>',
        'program.mp4': b'#!/bin/sh\nexit 0\n',
        'macho.mp4': b'\xcf\xfa\xed\xfe\x0c\x00\x00\x01' + b'\x00' * 64,
        'elf.mp3': b'\x7fELF\x02\x01\x01' + b'\x00' * 64,
        'script.wav': b'<script>fetch("/")</script>',
        'padded.webm': b'<html><body>' + b' ' * 9000,
        'picture-named.mp4': None,
        'sound-named.mp4': None,
        'still.mp4': b'\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heic'.ljust(6000, b'\x00'),
        'tagged-html.mp3': b'ID3\x03\x00\x00\x00\x00\x00\x10' + b'\x00' * 16 + b'<script>alert(1)</script>' + b' ' * 6000,
    }

    def setUp(self):
        super().setUp()
        bad = self.root / 'bad'
        bad.mkdir()
        for name, content in self.REFUSED.items():
            if content is None:
                content = picture('PNG') if name.startswith('picture') else wav_bytes()
            (bad / name).write_bytes(content)
        (bad / 'program.mp4').chmod(0o700)
        self.location = self.grant()['locationId']
        self.complete(self.location)
        self.found = {item['name']: item for item in self.items(self.location) if item['folder'] == 'bad'}

    def ref(self, name):
        item = self.found[name]
        return item['locationId'], item['itemId'], item['revision']

    def test_disguised_html_and_executables_are_refused_at_every_offset(self):
        from rag_worker.browse_locations import BrowseError
        for name in self.REFUSED:
            size = (self.root / 'bad' / name).stat().st_size
            for offset in sorted({0, 16, max(0, size - 4)}):
                with self.subTest(name=name, offset=offset):
                    with self.assertRaises(BrowseError) as caught:
                        self.sources.read(*self.ref(name), offset, 1024)
                    self.assertEqual(caught.exception.status, 415)



class RaceEvidenceTests(BrowseFixture):
    """Substitution inside the stat/open window: may be opened, is never read."""

    def _race(self, swap_name, swap, flags=None):
        from rag_worker import source_handles
        from rag_worker.browse_locations import BrowseError
        location = self.grant()['locationId']
        self.complete(location)
        item = self.by_name(location)['photo.png']
        real_open, real_read, opened, read, state = source_handles._openat, source_handles._pread, [], [], {}

        def openat(name, open_flags, dir_fd):
            if name == swap_name and (flags is None or open_flags == flags) and not state:
                swap()
                state['swapped'] = True
            fd = real_open(name, open_flags, dir_fd)
            opened.append(identity_fd(fd))
            return fd

        def pread(fd, size, offset):
            read.append(identity_fd(fd))
            return real_read(fd, size, offset)

        def identity_fd(fd):
            st = os.fstat(fd)
            return (st.st_dev, st.st_ino)

        descriptors = len(os.listdir('/dev/fd'))
        with patch.object(source_handles, '_openat', openat), patch.object(source_handles, '_pread', pread):
            with self.assertRaises(BrowseError) as caught:
                self.sources.read(item['locationId'], item['itemId'], item['revision'], 0, 64)
        self.assertTrue(state)
        self.assertEqual(caught.exception.status, 409)
        self.assertNotIn(self.sentinel_id, read, 'the substituted sentinel was read')
        self.assertEqual(len(os.listdir('/dev/fd')), descriptors, 'a substituted descriptor was left open')
        return opened

    def test_leaf_substituted_between_stat_and_open_is_refused_before_any_read(self):
        from rag_worker import source_handles
        album = self.root / 'album'

        def swap():
            (album / 'photo.png').rename(self.base / 'original.png')
            self.sentinel.rename(album / 'photo.png')

        self._race('photo.png', swap, source_handles.FILE_FLAGS)
        self.assertEqual((album / 'photo.png').read_bytes(), SENTINEL)

    def test_folder_substituted_between_stat_and_open_is_refused_before_any_read(self):
        def swap():
            (self.root / 'album').rename(self.base / 'original-album')
            self.outside.rename(self.root / 'album')

        self._race('album', swap)
        self.assertEqual((self.root / 'album' / 'photo.png').read_bytes(), SENTINEL)


if __name__ == '__main__':
    unittest.main()
