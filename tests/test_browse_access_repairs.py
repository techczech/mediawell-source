"""Regressions for the independent access review of trusted browsing (2026-10-29).

1-2. (Superseded) The disk preview cache these findings concerned was replaced by an in-memory
   cache after the re-review; its contract and preservation regressions are in
   test_browse_memory_admission.py.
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
CLIP = (b'\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isommp42').ljust(8192, b'\x00')


def scratch():
    return access.scratch()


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
    'tone.wav': (wav, 'audio/wav'),
    'tone.mp3': (lambda: MP3_FRAME * 12, 'audio/mpeg'),
    'tagged.mp3': (lambda: b'ID3\x03\x00\x00\x00\x00\x00\x10' + b'\x00' * 16 + MP3_FRAME * 12, 'audio/mpeg'),
    'tone.flac': (lambda: b'fLaC\x80\x00\x00\x22'.ljust(5000, b'\x00'), 'audio/flac'),
}
# Containers that can carry sound or video: recognised by header, admitted only by their
# probed streams. Header-and-padding samples cannot be confirmed (and without a probe nothing
# can), so they are refused; real files are covered in test_browse_memory_admission.py.
UNCONFIRMED = {
    'clip.mp4': lambda: CLIP,
    'clip.mov': lambda: b'\x00\x00\x00\x14ftypqt  \x00\x00\x02\x00qt  '.ljust(6000, b'\x00'),
    'clip.webm': lambda: b'\x1a\x45\xdf\xa3\x9f\x42\x86\x81\x01\x42\x82\x84webm'.ljust(6000, b'\x00'),
    'clip.avi': lambda: (b'RIFF' + struct.pack('<I', 5992) + b'AVI LIST').ljust(6000, b'\x00'),
    'tone.ogg': lambda: b'OggS\x00\x02'.ljust(5000, b'\x00'),
    'voice.m4a': lambda: b'\x00\x00\x00\x18ftypM4A \x00\x00\x02\x00isommp42'.ljust(5000, b'\x00'),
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
        for name, make in UNCONFIRMED.items():
            (self.root / 'mixed' / name).parent.mkdir(exist_ok=True)
            (self.root / 'mixed' / name).write_bytes(make())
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

    def test_unconfirmed_sound_or_video_containers_are_refused(self):
        from rag_worker.browse_locations import BrowseError
        from rag_worker.browse_sources import BrowseSources
        for sources, phrase in ((self.sources, 'could not confirm'),
                                (BrowseSources(self.registry, ffprobe=str(access.BUNDLED_FFPROBE)), 'not a supported')):
            if phrase == 'not a supported' and not access.BUNDLED_FFPROBE.is_file():
                continue
            for name in UNCONFIRMED:
                for offset in (0, 4096):
                    with self.subTest(name=name, offset=offset, probe=phrase):
                        with self.assertRaises(BrowseError) as caught:
                            sources.read(*self.ref('mixed', name), offset, 512)
                        self.assertEqual(caught.exception.status, 415)
                        self.assertIn(phrase, caught.exception.detail)

    def test_supported_media_is_served_with_its_detected_type(self):
        for name, (make, mime) in VALID.items():
            content = make()
            for offset in sorted({0, min(4096, len(content) - 1)}):
                with self.subTest(name=name, offset=offset):
                    chunk = self.sources.read(*self.ref('media', name), offset, 512)
                    self.assertEqual(chunk['mime'], mime)
                    self.assertEqual(base64.b64decode(chunk['data']), content[offset:offset + 512])

    @unittest.skipUnless((TEACHING / 'synthetic-lighthouse-walkthrough.mp4').is_file() and access.BUNDLED_FFPROBE.is_file(),
                         'teaching media or bundled ffprobe not present')
    def test_real_synthetic_teaching_media_is_recognised(self):
        from rag_worker.browse_sources import BrowseSources
        self.sources = BrowseSources(self.registry, ffprobe=str(access.BUNDLED_FFPROBE))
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
            self.sources.read(*self.ref('media', 'tone.wav'), 4096, 256)
        clip = identity(self.root / 'media' / 'tone.wav')
        self.assertEqual({ident for ident, _ in reads}, {clip})
        self.assertIn((clip, 0), reads, 'the header was not checked before an offset range')
        self.assertIn((clip, 4096), reads)

    def test_content_rewritten_under_an_unchanged_revision_is_refused(self):
        from rag_worker.browse_locations import BrowseError
        path = self.root / 'media' / 'tone.wav'
        self.assertEqual(self.sources.read(*self.ref('media', 'tone.wav'), 4096, 16)['mime'], 'audio/wav')
        st = path.stat()
        with open(path, 'r+b') as stream:
            stream.write(b'<!doctype html><script>alert(1)</script>'.ljust(64, b' '))
        os.utime(path, ns=(st.st_atime_ns, st.st_mtime_ns))
        with self.assertRaises(BrowseError) as caught:
            self.sources.read(*self.ref('media', 'tone.wav'), 4096, 16)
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
        sources = BrowseSources(registry)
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
            cache = Path(os.environ['SESSION_SEARCH_DATA']) / 'browse-cache'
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
            assert preview.content != b'FOREIGN'
            assert sorted(entry.name for entry in cache.iterdir()) == [{unknown!r}], 'the engine wrote to the disk cache folder'
            assert (cache / {unknown!r}).read_bytes() == b'FOREIGN', 'the engine changed an unknown cache file'
            print('ok')
        ''', data=self._data_with_unknown(unknown))

    def test_engine_content_route_serves_single_ranges_of_checked_media_only(self):
        self.run_engine(f'''
            from tests.test_browse_access_repairs import wav
            base = Path(os.environ['TEST_BASE'])
            folder = base / 'granted'
            audio = wav()
            (folder / 'talk.wav').write_bytes(audio)
            (folder / 'fake.wav').write_bytes(b'<!doctype html><script>alert(1)</script>')
            location = grant(folder).json()['locationId']
            settle(location)
            rows = {{row['name']: row for row in get(f'/api/browse/locations/{{location}}/items').json()['items']}}
            def content(name, range_header=None, revision=None):
                row = rows[name]
                headers = dict(AUTH, **({{'Range': range_header}} if range_header else {{}}))
                return record(client.get(f"/api/browse/items/{{location}}/{{row['itemId']}}/content", params={{'revision': revision or row['revision']}}, headers=headers))
            size = len(wav())
            first = content('talk.wav', 'bytes=4-11')
            assert first.status_code == 206 and first.content == audio[4:12], first.status_code
            assert first.headers['content-range'] == f'bytes 4-11/{{size}}' and first.headers['content-type'] == 'audio/wav'
            tail = content('talk.wav', 'bytes=-8')
            assert tail.status_code == 206 and tail.content == audio[-8:], tail.status_code
            whole = content('talk.wav', 'bytes=0-')
            assert whole.status_code == 206 and whole.content == audio, whole.status_code
            bare = content('talk.wav')
            assert bare.status_code == 400 and bare.content.count(b'RIFF') == 0 and 'content-range' not in bare.headers, bare.status_code
            assert content('talk.wav', f'bytes={{size}}-').status_code == 416
            for bad in ('bytes=0-1,4-5', 'items=0-1', 'bytes=-', 'bytes=9-2'):
                assert content('talk.wav', bad).status_code in (416, 422), bad
            assert content('talk.wav', 'bytes=0-9', revision='0' * 64).status_code == 409
            refused = content('fake.wav', 'bytes=0-9')
            assert refused.status_code == 415 and b'alert' not in refused.content, refused.status_code
            assert content('a.png', 'bytes=0-9').status_code == 415
            print('ok')
        ''')

    def test_engine_content_route_revocation_admission_and_response_budget(self):
        self.run_engine(f'''
            import asyncio
            from tests.test_browse_access_repairs import wav
            from rag_worker import browse_api, browse_sources, source_handles
            base = Path(os.environ['TEST_BASE'])
            folder = base / 'granted'
            audio = wav()
            (folder / 'talk.wav').write_bytes(audio)
            location = grant(folder).json()['locationId']
            settle(location)
            row = {{r['name']: r for r in get(f'/api/browse/locations/{{location}}/items').json()['items']}}['talk.wav']
            def content():
                return record(client.get(f"/api/browse/items/{{location}}/{{row['itemId']}}/content", params={{'revision': row['revision']}}, headers=dict(AUTH, Range='bytes=0-')))
            slots = browse_api._content_slots
            def free():
                held = [s for s in iter(lambda: slots.acquire(blocking=False), False)]
                for _ in held:
                    slots.release()
                return len(held)
            assert free() == browse_api.CONTENT_SLOTS == 8
            assert content().status_code == 206 and free() == 8, 'a finished response must give its slot back'
            # 1. Revocation during the read: the admitted request must not carry bytes.
            real_check = source_handles.SourceHandle.ensure_unchanged
            def revoking_check(self):
                real_check(self)  # the metadata check passes; revocation lands right after it
                browse_api.registry.revoke(location)
            source_handles.SourceHandle.ensure_unchanged = revoking_check
            during = content()
            source_handles.SourceHandle.ensure_unchanged = real_check
            assert during.status_code in (404, 409) and audio[:16] not in during.content, ('read admitted after revocation', during.status_code)
            assert free() == 8
            location = grant(folder).json()['locationId']
            settle(location)
            row = {{r['name']: r for r in get(f'/api/browse/locations/{{location}}/items').json()['items']}}['talk.wav']
            source_handles.SourceHandle.ensure_unchanged = revoking_check
            try:
                browse_api.sources.content(location, row['itemId'], row['revision'], 0, None)
                raise AssertionError('the service released bytes after revocation')
            except browse_api.BrowseError:
                pass
            finally:
                source_handles.SourceHandle.ensure_unchanged = real_check
            # 1b. Revocation after the service has the bytes but before they are sent.
            location = grant(folder).json()['locationId']
            settle(location)
            row = {{r['name']: r for r in get(f'/api/browse/locations/{{location}}/items').json()['items']}}['talk.wav']
            real_content = browse_sources.BrowseSources.content
            def late(self, *args):
                result = real_content(self, *args)
                browse_api.registry.revoke(location)
                return result
            browse_sources.BrowseSources.content = late
            after = content()
            browse_sources.BrowseSources.content = real_content
            assert after.status_code == 404 and audio[:16] not in after.content, ('bytes sent after revocation', after.status_code)
            assert content().status_code == 404 and free() == 8
            # 3. Budget: with every slot taken the route answers 503 with Retry-After and no bytes.
            location = grant(folder).json()['locationId']
            settle(location)
            row = {{r['name']: r for r in get(f'/api/browse/locations/{{location}}/items').json()['items']}}['talk.wav']
            taken = [slots.acquire(blocking=False) for _ in range(8)]
            busy = content()
            for _ in taken:
                slots.release()
            assert busy.status_code == 503 and busy.headers.get('retry-after') and audio[:16] not in busy.content, busy.status_code
            assert free() == 8
            # Release on each way a response can end: sent, send failure, cancellation, never sent.
            def run(send_behaviour):
                assert slots.acquire(blocking=False)
                response = browse_api._SlotResponse(b'x', status_code=206)
                async def send(message):
                    if message['type'] == 'http.response.body':
                        send_behaviour()
                async def go():
                    await response({{'type': 'http', 'method': 'GET', 'headers': []}}, None, send)
                try:
                    asyncio.run(go())
                except BaseException as error:
                    return type(error).__name__
            def fail():
                raise OSError('client went away')
            def cancel():
                raise asyncio.CancelledError()
            assert run(lambda: None) is None and free() == 8
            assert run(fail) == 'OSError' and free() == 8, 'slot leaked on a failed send'
            assert run(cancel) == 'CancelledError' and free() == 8, 'slot leaked on cancellation'
            assert slots.acquire(blocking=False)
            browse_api._SlotResponse(b'x'); import gc; gc.collect()
            assert free() == 8, 'slot leaked when a response was dropped unsent'
            print('ok')
        ''')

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
