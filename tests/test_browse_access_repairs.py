"""Regressions for the independent access review of trusted browsing (2026-10-29).

1. Preview-cache cleanup, eviction and reads act only on receipted, unchanged entries; unknown
   or substituted entries survive, including substitution at the deletion and publication
   windows, and publication never replaces an existing name.
2. A substituted cache ancestor never redirects a cache write, read or cleanup.
3. The original-byte reader serves only supported media content (checked on the descriptor
   before every range) with its detected MIME type.
4. Discovery continues past its default batch boundary to every file, without duplicates.
Plus the corrected race evidence: a leaf or folder substituted between the no-follow stat and
open may be opened, but is refused by the post-open check before any content is read.

Synthetic data only, under the repository's owned scratch folder.
"""
import base64
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import textwrap
import threading
import time
import unittest
from unittest.mock import patch

from tests import test_browse_access as access
from tests.test_browse_access import SENTINEL, BrowseFixture, identity, png

ROOT = Path(__file__).resolve().parents[1]
TEACHING = ROOT / 'desktop' / 'teaching-example'
KEY = ['%064x' % index for index in range(1, 9)]
CLIP = (b'\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isommp42').ljust(8192, b'\x00')


def scratch():
    return access.scratch()


def entry(directory, key):
    return Path(directory) / f'p-{key}.jpg'


def replace_with(path, content):
    """Put a new, foreign inode at `path` (written elsewhere, renamed into place)."""
    staging = path.with_name('staging-' + path.name)
    staging.write_bytes(content)
    os.replace(staging, path)
    return identity(path)


def cache_files(directory):
    return sorted(name for name in os.listdir(directory) if not name.startswith('receipts-'))


class CacheCase(unittest.TestCase):
    def setUp(self):
        self.base = scratch()
        self.addCleanup(shutil.rmtree, self.base, ignore_errors=True)
        (self.base / 'data').mkdir(mode=0o700)
        self.directory = self.base / 'data' / 'browse-cache'

    def cache(self, directory=None, budget=1024 * 1024):
        from rag_worker.browse_sources import PreviewCache
        cache = PreviewCache(directory or self.directory, budget)
        self.addCleanup(getattr(cache, 'close', lambda: None))
        return cache

    def closed(self, cache):
        getattr(cache, 'close', lambda: None)()


class CacheOwnershipTests(CacheCase):
    def test_purge_keeps_unknown_files_that_match_cache_names(self):
        self.directory.mkdir(mode=0o700)
        unknown = {entry(self.directory, 'a' * 64): b'FOREIGN-ENTRY', self.directory / ('.p-' + 'b' * 32 + '.tmp'): b'FOREIGN-TEMP',
                   self.directory / ('.q-' + 'c' * 32): b'FOREIGN-QUARANTINE'}
        for path, content in unknown.items():
            path.write_bytes(content)
        self.cache().purge()
        for path, content in unknown.items():
            self.assertTrue(path.exists(), f'{path.name} was deleted although the cache never wrote it')
            self.assertEqual(path.read_bytes(), content)

    def test_purge_removes_previews_published_by_an_earlier_engine(self):
        earlier = self.cache()
        self.assertTrue(earlier.put(KEY[0], b'one'))
        self.assertTrue(earlier.put(KEY[1], b'two'))
        self.closed(earlier)
        self.cache().purge()
        self.assertEqual(cache_files(self.directory), [])

    def test_replaced_entry_is_neither_served_nor_removed(self):
        cache = self.cache()
        self.assertTrue(cache.put(KEY[0], b'owned-preview'))
        self.assertEqual(cache.get(KEY[0]), b'owned-preview')
        foreign = replace_with(entry(self.directory, KEY[0]), b'FOREIGN-REPLACEMENT')
        self.assertIsNone(cache.get(KEY[0]), 'served bytes of an entry replaced since publication')
        cache.purge()
        self.closed(cache)
        self.cache().purge()
        self.assertEqual(identity(entry(self.directory, KEY[0])), foreign)
        self.assertEqual(entry(self.directory, KEY[0]).read_bytes(), b'FOREIGN-REPLACEMENT')

    def test_eviction_keeps_an_entry_replaced_after_publication(self):
        cache = self.cache(budget=8)
        self.assertTrue(cache.put(KEY[0], b'old-old'))
        replace_with(entry(self.directory, KEY[0]), b'FOREIGN')
        self.assertTrue(cache.put(KEY[1], b'new-new'))
        self.assertTrue(entry(self.directory, KEY[0]).exists(), 'eviction deleted an entry replaced after publication')
        self.assertEqual(entry(self.directory, KEY[0]).read_bytes(), b'FOREIGN')
        self.assertEqual(cache.get(KEY[1]), b'new-new')

    def _substitute_on_removal(self, target, content):
        """Before the first syscall that removes or moves `target`, put a foreign inode there."""
        real_unlink, real_rename, state = os.unlink, os.rename, {}

        def arrive(name):
            if os.path.basename(os.fspath(name)) == target.name and 'inode' not in state:
                state['inode'] = replace_with(target, content)

        def unlink(name, *args, **kwargs):
            arrive(name)
            return real_unlink(name, *args, **kwargs)

        def rename(source, destination, *args, **kwargs):
            arrive(source)
            return real_rename(source, destination, *args, **kwargs)

        return state, patch.object(os, 'unlink', unlink), patch.object(os, 'rename', rename)

    def test_substitution_at_the_eviction_deletion_window_is_preserved(self):
        cache = self.cache(budget=8)
        self.assertTrue(cache.put(KEY[0], b'old-old'))
        target = entry(self.directory, KEY[0])
        state, unlink, rename = self._substitute_on_removal(target, b'FOREIGN-AT-DELETION')
        with unlink, rename:
            cache.put(KEY[1], b'new-new')
        self.assertIn('inode', state, 'the cache never tried to remove the evicted entry')
        self.assertTrue(target.exists(), 'eviction deleted an entry substituted after its checks')
        self.assertEqual(identity(target), state['inode'])
        self.assertEqual(target.read_bytes(), b'FOREIGN-AT-DELETION')
        self.assertFalse([name for name in os.listdir(self.directory) if name.startswith('.q-')])

    def test_substitution_at_the_purge_deletion_window_is_preserved(self):
        earlier = self.cache()
        self.assertTrue(earlier.put(KEY[0], b'earlier-preview'))
        self.closed(earlier)
        target = entry(self.directory, KEY[0])
        state, unlink, rename = self._substitute_on_removal(target, b'FOREIGN-AT-PURGE')
        later = self.cache()
        with unlink, rename:
            later.purge()
        self.assertIn('inode', state)
        self.assertTrue(target.exists(), 'purge deleted an entry substituted after its checks')
        self.assertEqual(target.read_bytes(), b'FOREIGN-AT-PURGE')

    def test_publication_never_replaces_an_existing_name(self):
        cache = self.cache()
        target = entry(self.directory, KEY[2])
        real_rename, real_link, state = os.rename, os.link, {}

        def arrive(destination):
            if os.path.basename(os.fspath(destination)) == target.name and 'inode' not in state:
                state['inode'] = replace_with(target, b'FOREIGN-AT-PUBLICATION')

        def rename(source, destination, *args, **kwargs):
            arrive(destination)
            return real_rename(source, destination, *args, **kwargs)

        def link(source, destination, *args, **kwargs):
            arrive(destination)
            return real_link(source, destination, *args, **kwargs)

        with patch.object(os, 'rename', rename), patch.object(os, 'link', link):
            cache.put(KEY[2], b'our-preview')
        self.assertIn('inode', state, 'publication did not reach its final name')
        self.assertEqual(identity(target), state['inode'], 'publication replaced an existing file')
        self.assertEqual(target.read_bytes(), b'FOREIGN-AT-PUBLICATION')
        self.assertIsNone(cache.get(KEY[2]))
        self.assertEqual(cache_files(self.directory), [target.name])

    def test_cache_stays_within_its_byte_budget(self):
        cache = self.cache(budget=10_000)
        for index in range(200):
            cache.put('%064x' % (index + 100), bytes([index % 256]) * 1000)
        sizes = [os.path.getsize(self.directory / name) for name in cache_files(self.directory)]
        self.assertLessEqual(sum(sizes), 10_000)
        self.assertGreater(len(sizes), 0)
        self.assertLessEqual(sum(os.path.getsize(self.directory / name) for name in os.listdir(self.directory)
                                 if name.startswith('receipts-')), 4 * 1024 * 1024)

    def _crash(self, body):
        """Run `body` in a child engine process that dies abruptly at the injected point."""
        program = textwrap.dedent('''
            import os, sys
            from unittest.mock import patch
            sys.path.insert(0, sys.argv[1])
            from rag_worker.browse_sources import PreviewCache
            cache = PreviewCache(sys.argv[2], 1024 * 1024)
        ''') + textwrap.dedent(body)
        result = subprocess.run([sys.executable, '-B', '-c', program, str(ROOT), str(self.directory)], capture_output=True, text=True,
                                timeout=60, env=dict(os.environ, PYTHONDONTWRITEBYTECODE='1'))
        self.assertEqual(result.returncode, 9, result.stdout + result.stderr)

    def test_interrupted_publication_and_removal_are_cleaned_by_the_next_engine(self):
        # Dies after writing a temporary file, before it is published.
        self._crash('''
            def die(*args, **kwargs):
                os._exit(9)
            with patch.object(os, 'link', die), patch.object(os, 'rename', die):
                cache.put('%064x' % 1, b'interrupted-preview')
        ''')
        self.assertTrue([name for name in os.listdir(self.directory) if name.startswith('.p-')])
        self.cache().purge()
        self.assertEqual(cache_files(self.directory), [])

    def test_interrupted_removal_leaves_nothing_after_the_next_purge(self):
        self._crash('''
            assert cache.put('%064x' % 1, b'first')
            real = os.unlink
            def die(name, *args, **kwargs):
                if os.path.basename(name).startswith('.q-') or os.path.basename(name).startswith('p-'):
                    os._exit(9)
                return real(name, *args, **kwargs)
            cache.budget = 6
            with patch.object(os, 'unlink', die):
                cache.put('%064x' % 2, b'second')
        ''')
        self.cache().purge()
        self.assertEqual(cache_files(self.directory), [])

    def test_unknown_receipt_journal_disables_caching_and_is_left_alone(self):
        self.directory.mkdir(mode=0o700)
        journal = self.directory / 'receipts-a.log'
        journal.write_bytes(b'not a journal this cache wrote\n')
        cache = self.cache()
        self.assertFalse(cache.put(KEY[0], b'preview'))
        cache.purge()
        self.assertEqual(journal.read_bytes(), b'not a journal this cache wrote\n')
        self.assertEqual(cache_files(self.directory), [])


class CacheFolderChainTests(CacheCase):
    def test_linked_cache_parent_is_never_written(self):
        outside = self.base / 'outside'
        outside.mkdir(mode=0o700)
        (self.base / 'parent').symlink_to(outside, target_is_directory=True)
        cache = self.cache(self.base / 'parent' / 'browse-cache')
        self.assertFalse(cache.put(KEY[0], b'cache-payload'))
        cache.purge()
        self.assertEqual(list(outside.iterdir()), [], 'a cache write followed a linked ancestor')

    def test_substituted_ancestor_refuses_writes_reads_and_cleanup(self):
        # The project folder or the data folder is replaced by a real, private outside tree of the
        # same shape that holds an unknown preview-named file.
        for level, inside in (('project', ('data', 'browse-cache')), ('data', ('browse-cache',))):
            with self.subTest(level=level):
                case = self.base / 'case'
                self.addCleanup(shutil.rmtree, case, ignore_errors=True)
                shutil.rmtree(case, ignore_errors=True)
                project = case / 'project'
                (project / 'data').mkdir(parents=True, mode=0o700)
                cache = self.cache(project / 'data' / 'browse-cache')
                self.assertTrue(cache.put(KEY[0], b'bound-preview'))
                self.assertTrue(cache.put(KEY[1], b'bound-other'))
                swapped = project if level == 'project' else project / 'data'
                outside = case / 'outside-tree'
                outside.joinpath(*inside).mkdir(parents=True, mode=0o700)
                for folder in (outside, *outside.joinpath(*inside).parents):
                    if case in folder.parents and folder != case:
                        folder.chmod(0o700)
                entry(outside.joinpath(*inside), KEY[1]).write_bytes(b'OUTSIDE-UNKNOWN')
                snapshot = lambda top: sorted((str(path.relative_to(top)), path.read_bytes() if path.is_file() else None)
                                              for path in top.rglob('*'))
                before = snapshot(outside)
                swapped.rename(swapped.with_name(swapped.name + '-moved'))
                outside.rename(swapped)
                self.assertFalse(cache.put(KEY[2], b'redirected?'))
                self.assertIsNone(cache.get(KEY[1]), 'read a preview through a substituted ancestor')
                cache.purge()
                self.assertEqual(snapshot(swapped), before, 'the substituted outside tree changed')
                self.closed(cache)

    def test_ancestor_swap_inside_the_descriptor_window_writes_only_the_bound_folder(self):
        project = self.base / 'project'
        (project / 'data').mkdir(parents=True, mode=0o700)
        cache = self.cache(project / 'data' / 'browse-cache')
        self.assertTrue(cache.put(KEY[0], b'first'))
        bound = identity(project / 'data' / 'browse-cache')
        outside = self.base / 'outside-tree'
        (outside / 'data' / 'browse-cache').mkdir(parents=True, mode=0o700)
        outside_cache = identity(outside / 'data' / 'browse-cache')
        real_open, created = os.open, []

        def watched(name, flags, *args, dir_fd=None, **kwargs):
            if isinstance(name, str) and name.startswith('.p-') and flags & os.O_CREAT and not created:
                project.rename(self.base / 'project-moved')
                outside.rename(project)
            if flags & os.O_CREAT and dir_fd is not None:
                created.append(identity_of(dir_fd))
            return real_open(name, flags, *args, dir_fd=dir_fd, **kwargs)

        def identity_of(fd):
            st = os.fstat(fd)
            return (st.st_dev, st.st_ino)

        with patch.object(os, 'open', watched):
            cache.put(KEY[1], b'second')
        self.assertTrue(created)
        self.assertNotIn(outside_cache, created, 'a cache file was created in the substituted folder')
        self.assertTrue(all(ident == bound for ident in created), created)
        self.assertEqual(sorted(path.name for path in (project / 'data' / 'browse-cache').iterdir()), [])
        moved = self.base / 'project-moved' / 'data' / 'browse-cache'
        self.assertIn(entry(moved, KEY[1]).name, os.listdir(moved))

    def test_data_folder_writable_by_others_is_not_used(self):
        (self.base / 'data').chmod(0o777)
        self.addCleanup((self.base / 'data').chmod, 0o700)
        self.assertFalse(self.cache().put(KEY[0], b'preview'))
        self.assertFalse(self.directory.exists())


def wav():
    import io
    import wave
    out = io.BytesIO()
    with wave.open(out, 'wb') as writer:
        writer.setnchannels(1)
        writer.setsampwidth(2)
        writer.setframerate(8000)
        writer.writeframes(b'\x00\x00' * 4000)
    return out.getvalue()


def picture(fmt, **options):
    import io
    from PIL import Image
    out = io.BytesIO()
    Image.new('RGB', (12, 9), 'teal').save(out, format=fmt, **options)
    return out.getvalue()


MP3_FRAME = b'\xff\xfb\x90\x64' + b'\x00' * 413
VALID = {
    'photo.jpg': (lambda: picture('JPEG'), 'image/jpeg'),
    'jpeg-named.png': (lambda: picture('JPEG'), 'image/jpeg'),
    'picture.png': (lambda: picture('PNG'), 'image/png'),
    'picture.gif': (lambda: picture('GIF'), 'image/gif'),
    'picture.bmp': (lambda: picture('BMP'), 'image/bmp'),
    'picture.tif': (lambda: picture('TIFF'), 'image/tiff'),
    'picture.webp': (lambda: picture('WEBP'), 'image/webp'),
    'clip.mp4': (lambda: CLIP, 'video/mp4'),
    'clip.mov': (lambda: b'\x00\x00\x00\x14ftypqt  \x00\x00\x02\x00qt  '.ljust(6000, b'\x00'), 'video/quicktime'),
    'clip.webm': (lambda: b'\x1a\x45\xdf\xa3\x9f\x42\x86\x81\x01\x42\x82\x84webm'.ljust(6000, b'\x00'), 'video/webm'),
    'clip.avi': (lambda: (b'RIFF' + struct.pack('<I', 5992) + b'AVI LIST').ljust(6000, b'\x00'), 'video/x-msvideo'),
    'tone.wav': (wav, 'audio/wav'),
    'tone.mp3': (lambda: MP3_FRAME * 12, 'audio/mpeg'),
    'tagged.mp3': (lambda: b'ID3\x03\x00\x00\x00\x00\x00\x10' + b'\x00' * 16 + MP3_FRAME * 12, 'audio/mpeg'),
    'tone.flac': (lambda: b'fLaC\x80\x00\x00\x22'.ljust(5000, b'\x00'), 'audio/flac'),
    'tone.ogg': (lambda: b'OggS\x00\x02'.ljust(5000, b'\x00'), 'audio/ogg'),
    'voice.m4a': (lambda: b'\x00\x00\x00\x18ftypM4A \x00\x00\x02\x00isommp42'.ljust(5000, b'\x00'), 'audio/mp4'),
}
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


class ContentValidationTests(BrowseFixture):
    def setUp(self):
        super().setUp()
        for name, (make, _) in VALID.items():
            (self.root / 'media' / name).parent.mkdir(exist_ok=True)
            (self.root / 'media' / name).write_bytes(make())
        for name, content in REFUSED.items():
            if content is None:
                content = picture('PNG') if name.startswith('picture') else wav()
            (self.root / 'bad' / name).parent.mkdir(exist_ok=True)
            (self.root / 'bad' / name).write_bytes(content)
        (self.root / 'bad' / 'program.mp4').chmod(0o700)
        self.location = self.grant()['locationId']
        self.complete(self.location)
        self.found = {(item['folder'], item['name']): item for item in self.items(self.location)}

    def ref(self, folder, name):
        item = self.found[(folder, name)]
        return item['locationId'], item['itemId'], item['revision']

    def test_disguised_html_and_executables_are_refused_at_every_offset(self):
        from rag_worker.browse_locations import BrowseError
        for name in REFUSED:
            size = (self.root / 'bad' / name).stat().st_size
            for offset in sorted({0, 16, max(0, size - 4)}):
                with self.subTest(name=name, offset=offset):
                    with self.assertRaises(BrowseError) as caught:
                        self.sources.read(*self.ref('bad', name), offset, 1024)
                    self.assertEqual(caught.exception.status, 415)

    def test_supported_media_is_served_with_its_detected_type(self):
        for name, (make, mime) in VALID.items():
            content = make()
            for offset in sorted({0, min(4096, len(content) - 1)}):
                with self.subTest(name=name, offset=offset):
                    chunk = self.sources.read(*self.ref('media', name), offset, 512)
                    self.assertEqual(chunk['mime'], mime)
                    self.assertEqual(base64.b64decode(chunk['data']), content[offset:offset + 512])

    @unittest.skipUnless((TEACHING / 'synthetic-lighthouse-walkthrough.mp4').is_file(), 'teaching media not present')
    def test_real_synthetic_teaching_media_is_recognised(self):
        shutil.copyfile(TEACHING / 'synthetic-lighthouse-walkthrough.mp4', self.root / 'walk.mp4')
        shutil.copyfile(TEACHING / 'synthetic-harbour-briefing.m4a', self.root / 'brief.m4a')
        location = self.grant()['locationId']
        self.complete(location)
        found = self.by_name(location)
        for name, mime in (('walk.mp4', 'video/mp4'), ('brief.m4a', 'audio/mp4')):
            item = found[name]
            self.assertEqual(self.sources.read(item['locationId'], item['itemId'], item['revision'], 100_000, 64)['mime'], mime)

    def test_every_range_checks_the_header_through_the_same_descriptor(self):
        from rag_worker import source_handles
        real, reads = source_handles._pread, []

        def recording(fd, size, offset):
            st = os.fstat(fd)
            reads.append(((st.st_dev, st.st_ino), offset))
            return real(fd, size, offset)

        with patch.object(source_handles, '_pread', recording):
            self.sources.read(*self.ref('media', 'clip.mp4'), 4096, 256)
        clip = identity(self.root / 'media' / 'clip.mp4')
        self.assertEqual({ident for ident, _ in reads}, {clip})
        self.assertIn((clip, 0), reads, 'the header was not checked before an offset range')
        self.assertIn((clip, 4096), reads)

    def test_content_rewritten_under_an_unchanged_revision_is_refused(self):
        from rag_worker.browse_locations import BrowseError
        path = self.root / 'media' / 'clip.mp4'
        self.assertEqual(self.sources.read(*self.ref('media', 'clip.mp4'), 4096, 16)['mime'], 'video/mp4')
        st = path.stat()
        with open(path, 'r+b') as stream:
            stream.write(b'<!doctype html><script>alert(1)</script>'.ljust(64, b' '))
        os.utime(path, ns=(st.st_atime_ns, st.st_mtime_ns))
        with self.assertRaises(BrowseError) as caught:
            self.sources.read(*self.ref('media', 'clip.mp4'), 4096, 16)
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


class ContinuationTests(unittest.TestCase):
    def setUp(self):
        self.base = scratch()
        self.addCleanup(shutil.rmtree, self.base, ignore_errors=True)

    def registry(self, **options):
        from rag_worker.browse_locations import LocationRegistry
        registry = LocationRegistry(**options)
        self.addCleanup(registry.close)
        return registry

    def settle(self, registry, location, timeout=120):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            state = registry.state(location)
            if state['discovery'] not in ('running', 'stopping'):
                return state
            time.sleep(0.01)
        self.fail('discovery did not settle')

    def grant(self, registry, root):
        st = root.stat()
        return registry.grant(str(root), str(st.st_dev), str(st.st_ino))['locationId']

    def all_pages(self, registry, location, timeout=300):
        """Pages to the end as a gallery would, waiting while a continued batch runs."""
        rows, cursor, deadline, idle = [], None, time.monotonic() + timeout, None
        while time.monotonic() < deadline:
            page = registry.page(location, cursor, 250)
            rows += page['items']
            if page['cursor'] is None:
                return rows, page
            if page['items'] or page['discovery'] in ('running', 'stopping'):
                idle = None
            elif idle is None:
                idle = time.monotonic()
            elif time.monotonic() - idle > 3:
                self.fail(f'paging reached a dead end at {len(rows)} items: discovery never continued')
            if not page['items']:
                time.sleep(0.01)
            cursor = page['cursor']
        self.fail('paging did not reach the end of the inventory')

    def test_discovery_continues_past_the_default_batch_boundary(self):
        from rag_worker import browse_locations
        large = self.base / 'large'
        (large / 'nested').mkdir(parents=True)
        expected = set()
        for index in range(100_001):
            os.close(os.open(large / f'{index:06d}.txt', os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
            expected.add(('', f'{index:06d}.txt'))
        for index in range(5):
            (large / 'nested' / f'n{index}.txt').write_bytes(b'')
            expected.add(('nested', f'n{index}.txt'))
        registry = self.registry()
        location = self.grant(registry, large)
        first = self.settle(registry, location)
        boundary = getattr(browse_locations, 'DISCOVERY_BATCH', None) or browse_locations.MAX_ITEMS
        self.assertEqual(boundary, 100_000)
        self.assertEqual((first['foundCount'], first['inventoryComplete']), (100_000, False))
        early = registry.page(location, None, 250)['items']
        rows, last = self.all_pages(registry, location)
        state = registry.state(location)
        self.assertEqual(state['discovery'], 'complete')
        self.assertTrue(state['inventoryComplete'] and last['inventoryComplete'])
        self.assertEqual(state['foundCount'], len(expected))
        self.assertEqual(len(rows), len(expected))
        self.assertEqual(len({row['itemId'] for row in rows}), len(rows), 'an item was listed twice')
        self.assertEqual({(row['folder'], row['name']) for row in rows}, expected, 'a file was never discovered')
        self.assertEqual([row['itemId'] for row in rows[:250]], [row['itemId'] for row in early])
        # Items discovered after the boundary are ordinary readable references.
        from rag_worker.browse_sources import BrowseSources
        sources = BrowseSources(registry, self.base / 'no-cache')
        for row in rows[100_000:]:
            self.assertEqual(sources.inspect(row['locationId'], row['itemId'], row['revision'])['availability'], 'available')

    def tree(self):
        root = self.base / 'tree'
        expected = set()
        for folder in ('', 'a', 'b/c'):
            (root / folder).mkdir(parents=True, exist_ok=True)
            for index in range(10):
                (root / folder / f'{index}.txt').write_bytes(b'x')
                expected.add((folder, f'{index}.txt'))
        (root / '.hidden').write_bytes(b'')
        (root / 'link.txt').symlink_to(root / '0.txt')
        return root, expected

    def test_resume_continues_a_paused_batch_without_duplicates_or_recounting(self):
        root, expected = self.tree()
        registry = self.registry(batch_items=7)
        location = self.grant(registry, root)
        state = self.settle(registry, location)
        self.assertEqual((state['foundCount'], state['discovery'], state['limitReached']), (7, 'stopped', True))
        for _ in range(20):
            if state['discovery'] == 'complete':
                break
            registry.resume(location)
            state = self.settle(registry, location)
        self.assertEqual(state['discovery'], 'complete')
        self.assertFalse(state['limitReached'])
        self.assertEqual(state['skipped'], 1)
        rows = []
        cursor = None
        while True:
            page = registry.page(location, cursor, 250)
            rows += page['items']
            cursor = page['cursor']
            if cursor is None:
                break
        self.assertEqual(len({row['itemId'] for row in rows}), len(rows))
        self.assertEqual({(row['folder'], row['name']) for row in rows}, expected)

    def test_a_persons_stop_is_not_continued_by_paging(self):
        root, expected = self.tree()
        registry = self.registry(batch_items=5)
        location = self.grant(registry, root)
        self.assertTrue(self.settle(registry, location)['limitReached'])
        stopped = registry.stop(location)
        self.assertEqual((stopped['discovery'], stopped['limitReached']), ('stopped', False))
        page = registry.page(location, None, 250)
        self.assertEqual(registry.page(location, page['cursor'], 250)['items'], [])
        time.sleep(0.05)
        self.assertEqual(registry.state(location)['foundCount'], 5)
        registry.resume(location)
        rows, _ = self.all_pages(registry, location)
        self.assertEqual({(row['folder'], row['name']) for row in rows}, expected)

    def test_close_while_paused_returns_promptly_and_starts_nothing(self):
        root, _ = self.tree()
        workers = lambda: {thread for thread in threading.enumerate() if thread.name == 'mediawell-browse-discovery'}
        earlier = workers()
        registry = self.registry(batch_items=3)
        location = self.grant(registry, root)
        self.settle(registry, location)
        started = time.monotonic()
        registry.close(timeout=0.5)
        self.assertLess(time.monotonic() - started, 1)
        self.assertFalse(workers() - earlier)
        from rag_worker.browse_locations import BrowseError
        with self.assertRaises(BrowseError):
            registry.page(location, None, 10)


class RouteRepairTests(unittest.TestCase):
    CONTROL = access.EngineRouteTests.CONTROL
    run_engine = access.EngineRouteTests.run_engine

    def test_engine_read_route_refuses_disguised_content_and_keeps_unknown_cache_files(self):
        unknown = 'p-' + 'a' * 64 + '.jpg'
        self.run_engine(f'''
            import base64
            base = Path(os.environ['TEST_BASE'])
            from rag_worker import browse_api
            browse_api.start()  # what the engine lifespan runs at start (TestClient here runs no lifespan)
            cache = Path(os.environ['SESSION_SEARCH_DATA']) / 'browse-cache'
            assert (cache / {unknown!r}).read_bytes() == b'FOREIGN', 'engine start removed an unknown cache file'
            folder = base / 'granted'
            (folder / 'html.png').write_bytes(b'<!doctype html><script>alert(1)</script>')
            program = folder / 'program.mp4'
            program.write_bytes(b'#!/bin/sh\\nexit 0\\n')
            program.chmod(0o700)
            location = grant(folder).json()['locationId']
            settle(location)
            rows = {{row['name']: row for row in get(f'/api/browse/locations/{{location}}/items').json()['items']}}
            for name in ('html.png', 'program.mp4'):
                response = get(f"/api/browse/items/{{location}}/{{rows[name]['itemId']}}/read", revision=rows[name]['revision'], offset=0, length=1024)
                assert response.status_code == 415, (name, response.status_code, response.text)
                assert 'data' not in response.json()
            good = get(f"/api/browse/items/{{location}}/{{rows['a.png']['itemId']}}/read", revision=rows['a.png']['revision'], offset=0, length=1024)
            assert good.status_code == 200 and good.json()['mime'] == 'image/png', good.text
            preview = get(f"/api/browse/items/{{location}}/{{rows['a.png']['itemId']}}/preview", revision=rows['a.png']['revision'])
            assert preview.status_code == 200
            print('ok')
        ''', data=self._data_with_unknown(unknown))

    def _data_with_unknown(self, unknown):
        base = scratch()
        self.addCleanup(shutil.rmtree, base, ignore_errors=True)
        cache = base / 'data' / 'browse-cache'
        cache.mkdir(parents=True, mode=0o700)
        (base / 'data').chmod(0o700)
        (cache / unknown).write_bytes(b'FOREIGN')
        return base / 'data'


if __name__ == '__main__':
    unittest.main()
