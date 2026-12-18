"""Regressions for the independent re-review of the browse access repairs (2026-10-29).

1-2. Unsaved browsing caches previews in engine memory only. Engine start, previews, reads,
     eviction and close perform no filesystem operation on any cache folder; an existing
     disk cache from an earlier build (marker journals with fabricated receipts, foreign and
     immutable entries, temporaries, quarantine names, folders, links, a linked cache folder)
     stays byte-, inode-, mode- and flag-identical, and its files are never served.
3.   The memory cache keeps exact accounting within its byte and entry bounds under key
     replacement, oversized values, concurrent use and close, and never retains a caller's
     buffer.
4.   A container that can carry sound or video is admitted by its probed streams, not by its
     name: video under a sound name and sound under a video name are refused; genuine
     counterparts keep their detected MIME type.
5.   Paging's demand cannot resume discovery after a concurrent stop (or after another run),
     explicit resume still works, and nothing starts after close.

Synthetic data only, under the repository's owned scratch folder.
"""
import base64
import hashlib
import json
import os
from pathlib import Path
import random
import shutil
import stat
import subprocess
import sys
import textwrap
import threading
import time
import unittest
from unittest.mock import patch

from tests import test_browse_access as access
from tests.test_browse_access import BUNDLED_FFPROBE, BrowseFixture, png
from tests.engine_test_tools import require_tool

ROOT = Path(__file__).resolve().parents[1]
TEACHING = ROOT / 'desktop' / 'teaching-example'
BUNDLED_FFMPEG = BUNDLED_FFPROBE.with_name('ffmpeg')
WALK = TEACHING / 'synthetic-lighthouse-walkthrough.mp4'
BRIEF = TEACHING / 'synthetic-harbour-briefing.m4a'
HAVE_TEACHING_MEDIA = WALK.is_file() and BRIEF.is_file()
MAGIC = b'mediawell-preview-receipts 1\n'
CACHE_NAMES = ('browse-cache', 'receipts-', '.q-', '.p-', 'p-')


def scratch():
    return access.scratch()


def tree_state(top):
    """Everything observable about a folder tree without following links."""
    state = {}
    for folder, names, files in os.walk(top, followlinks=False):
        for name in names + files:
            path = Path(folder) / name
            st = os.lstat(path)
            row = [stat.S_IFMT(st.st_mode), stat.S_IMODE(st.st_mode), st.st_dev, st.st_ino, st.st_size,
                   st.st_mtime_ns, st.st_nlink, getattr(st, 'st_flags', 0)]
            if stat.S_ISREG(st.st_mode):
                row.append(hashlib.sha256(path.read_bytes()).hexdigest())
            elif stat.S_ISLNK(st.st_mode):
                row.append(os.readlink(path))
            state[str(path.relative_to(top))] = row
    st = os.lstat(top)
    state['.'] = [stat.S_IFMT(st.st_mode), stat.S_IMODE(st.st_mode), st.st_ino, getattr(st, 'st_flags', 0)]
    return state


def clear_flags(top):
    for folder, names, files in os.walk(top, followlinks=False):
        for name in names + files:
            try:
                os.chflags(Path(folder) / name, 0, follow_symlinks=False)
            except OSError:
                pass


AUDIT = '''
import sys as _sys
_CACHE_EVENTS = []
_WATCHED = {'open', 'os.remove', 'os.rename', 'os.link', 'os.mkdir', 'os.rmdir', 'os.symlink', 'os.truncate',
            'os.chmod', 'os.chflags', 'os.lchflags', 'os.utime', 'os.listdir', 'os.scandir', 'shutil.rmtree'}
_NAMES = %r
def _audit(event, args):
    if event in _WATCHED:
        for value in args:
            text = value.decode('utf-8', 'replace') if isinstance(value, bytes) else value
            if isinstance(text, str) and any(part.startswith(_NAMES) or '/browse-cache' in text for part in text.split('/')):
                _CACHE_EVENTS.append([event, text])
_sys.addaudithook(_audit)
''' % (CACHE_NAMES,)


class EngineCachePreservationTests(unittest.TestCase):
    """Findings 1 and 2: the real engine (FastAPI lifespan included) leaves disk caches alone."""

    def foreign_cache(self, data):
        cache = data / 'browse-cache'
        cache.mkdir(mode=0o700)
        foreign = cache / ('p-' + 'a' * 64 + '.jpg')
        foreign.write_bytes(b'\xff\xd8\xff\xe0FOREIGN-PREVIEW-NOT-OURS')
        st = foreign.stat()
        (cache / 'receipts-a.log').write_bytes(MAGIC + b'foreign notes kept by someone else\n')
        (cache / 'receipts-b.log').write_bytes(
            MAGIC + b'L %s %d %d %d %d\n' % (foreign.name.encode(), st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns))
        immutable = cache / ('p-' + 'b' * 64 + '.jpg')
        immutable.write_bytes(b'IMMUTABLE-ENTRY')
        os.chflags(immutable, stat.UF_IMMUTABLE)
        (cache / ('.q-' + 'c' * 32)).write_bytes(b'QUARANTINE-NAMED')
        (cache / ('.p-' + 'd' * 32 + '.tmp')).write_bytes(b'TEMPORARY-NAMED')
        (cache / 'keep-dir').mkdir()
        (cache / 'keep-dir' / 'inside.txt').write_bytes(b'inside')
        (cache / ('p-' + 'e' * 64 + '.jpg')).symlink_to(data.parent / 'outside' / 'secret.png')
        return cache, foreign

    def run_engine(self, data_setup):
        """Starts the real engine with its lifespan, previews and reads, then shuts it down."""
        base = scratch()
        self.addCleanup(shutil.rmtree, base, ignore_errors=True)
        self.addCleanup(clear_flags, base)
        (base / 'outside').mkdir()
        (base / 'outside' / 'secret.png').write_bytes(access.SENTINEL)
        (base / 'granted').mkdir()
        for index in range(4):
            png(base / 'granted' / f'p{index}.png', (64, 48), (index * 50, 90, 10))
        data, watched = data_setup(base)
        before = tree_state(watched)
        body = AUDIT + access.ENGINE_PREAMBLE + textwrap.dedent('''
            base = Path(os.environ['TEST_BASE'])
            served = []
            with TestClient(app, base_url='http://127.0.0.1:19876') as live:
                client = live  # the lifespan runs: engine start and close as in the app
                location = grant(base / 'granted').json()['locationId']
                settle(location)
                rows = get(f'/api/browse/locations/{location}/items').json()['items']
                for _ in range(2):  # the second round is served from the cache
                    for row in rows:
                        preview = get(f"/api/browse/items/{location}/{row['itemId']}/preview", revision=row['revision'])
                        assert preview.status_code == 200, preview.text
                        served.append(preview.content.hex())
                        read = get(f"/api/browse/items/{location}/{row['itemId']}/read", revision=row['revision'], offset=0, length=64)
                        assert read.status_code == 200, read.text
            print(json.dumps({'events': _CACHE_EVENTS, 'served': served}))
        ''')
        env = {key: value for key, value in os.environ.items() if not key.startswith('SESSION_SEARCH_')}
        env.update(SESSION_SEARCH_DESKTOP='1', SESSION_SEARCH_DATA=str(data), SESSION_SEARCH_PORT='19876',
                   SESSION_SEARCH_TOKEN='synthetic-launch-token', SESSION_SEARCH_VERSION='test-version',
                   SESSION_SEARCH_BROWSE_CONTROL=access.EngineRouteTests.CONTROL, TEST_CONTROL=access.EngineRouteTests.CONTROL,
                   HF_HOME=str(base / 'models'), PYTHONDONTWRITEBYTECODE='1', TEST_BASE=str(base),
                   PYTHONPATH=os.pathsep.join(filter(None, [str(ROOT), os.environ.get('PYTHONPATH', '')])))
        result = subprocess.run([sys.executable, '-B', '-c', body], cwd=ROOT, env=env, text=True, capture_output=True, timeout=120)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        report = json.loads(result.stdout.strip().splitlines()[-1])
        return before, tree_state(watched), report

    def test_engine_never_touches_an_existing_disk_cache_with_fabricated_receipts(self):
        captured = {}

        def setup(base):
            data = base / 'data'
            data.mkdir(mode=0o700)
            captured['cache'], captured['foreign'] = self.foreign_cache(data)
            return data, captured['cache']

        before, after, report = self.run_engine(setup)
        self.assertEqual(after, before, 'an existing cache file, journal or folder changed')
        self.assertEqual(report['events'], [], 'the engine operated on cache files')
        foreign = captured['foreign'].read_bytes().hex()
        self.assertFalse([value for value in report['served'] if foreign in value or value == foreign],
                         'a foreign cache file was served')
        self.assertEqual(len(report['served']), 8)
        self.assertEqual(report['served'][:4], report['served'][4:])

    def test_engine_never_writes_through_a_linked_cache_folder(self):
        def setup(base):
            data = base / 'data'
            data.mkdir(mode=0o700)
            elsewhere = base / 'elsewhere'
            elsewhere.mkdir(mode=0o700)
            (elsewhere / 'keep.txt').write_bytes(b'keep')
            (data / 'browse-cache').symlink_to(elsewhere)
            return data, elsewhere

        before, after, report = self.run_engine(setup)
        self.assertEqual(after, before)
        self.assertEqual(report['events'], [])


class MemoryCacheTests(unittest.TestCase):
    """Finding 3: exact accounting and bounds of the in-memory preview cache."""

    @staticmethod
    def key(index):
        return '%064x' % index

    def cache(self, **bounds):
        from rag_worker.browse_cache import PreviewCache
        cache = PreviewCache(**bounds)
        self.addCleanup(cache.close)
        return cache

    def assert_accounted(self, cache):
        with cache._lock:
            actual = sum(len(value) for value in cache._entries.values())
            self.assertEqual(cache._used, actual, 'accounted bytes differ from retained bytes')
            self.assertLessEqual(cache._used, cache.budget)
            self.assertLessEqual(len(cache._entries), cache.max_entries)
            self.assertTrue(all(type(value) is bytes for value in cache._entries.values()))

    def test_defaults_are_within_the_plan_budget(self):
        from rag_worker import browse_cache
        cache = self.cache()
        self.assertLessEqual(cache.budget, 512 * 1024 * 1024)
        self.assertEqual(cache.entry_max, 512 * 1024)
        self.assertGreater(cache.max_entries, 200)
        self.assertLessEqual(cache.max_entries, 8192)
        self.assertNotIn('os', vars(browse_cache), 'the memory cache imports no filesystem module')

    def test_least_recently_used_entries_are_dropped_to_fit_the_byte_budget(self):
        cache = self.cache(budget=100, entry_max=60, max_entries=10)
        for index in range(3):
            self.assertTrue(cache.put(self.key(index), bytes([index]) * 30))
        self.assertIsNotNone(cache.get(self.key(0)))  # now most recently used
        self.assertTrue(cache.put(self.key(3), b'x' * 30))
        self.assertIsNone(cache.get(self.key(1)), 'the least recently used entry was kept')
        self.assertEqual(cache.get(self.key(0)), b'\x00' * 30)
        self.assertEqual(cache.stats()['bytes'], 90)
        self.assert_accounted(cache)

    def test_entry_bound_is_kept(self):
        cache = self.cache(budget=10_000, entry_max=100, max_entries=3)
        for index in range(10):
            cache.put(self.key(index), b'y' * 10)
        self.assertEqual(cache.stats()['entries'], 3)
        self.assertEqual([cache.get(self.key(index)) is not None for index in range(7, 10)], [True] * 3)
        self.assert_accounted(cache)

    def test_replacing_a_key_releases_the_replaced_bytes(self):
        cache = self.cache(budget=100, entry_max=100, max_entries=10)
        for size in (40, 90, 10, 100, 1):
            self.assertTrue(cache.put(self.key(1), b'r' * size))
            self.assertEqual(cache.stats(), {'entries': 1, 'bytes': size, 'budget': 100, 'maxEntries': 10, 'closed': False})
            self.assert_accounted(cache)

    def test_oversized_and_invalid_values_change_nothing(self):
        cache = self.cache(budget=100, entry_max=50, max_entries=10)
        cache.put(self.key(1), b'a' * 40)
        cache.put(self.key(2), b'b' * 40)
        before = cache.stats()
        for _ in range(20):  # repeated failures
            self.assertFalse(cache.put(self.key(3), b'c' * 51))
            self.assertFalse(cache.put(self.key(1), b'c' * 51))
            self.assertFalse(cache.put(self.key(4), b''))
            self.assertFalse(cache.put('not-a-key', b'c'))
            self.assertFalse(cache.put(self.key(5), 'text is not bytes'))
        self.assertEqual(cache.stats(), before)
        self.assertEqual(cache.get(self.key(1)), b'a' * 40)
        self.assert_accounted(cache)

    def test_an_entry_larger_than_the_budget_is_refused(self):
        cache = self.cache(budget=30, entry_max=50, max_entries=10)
        cache.put(self.key(1), b'k' * 20)
        self.assertFalse(cache.put(self.key(2), b'z' * 31))
        self.assertEqual(cache.get(self.key(1)), b'k' * 20)
        self.assert_accounted(cache)

    def test_a_caller_buffer_is_copied_never_retained(self):
        cache = self.cache(budget=1000, entry_max=1000, max_entries=10)
        buffer = bytearray(b'q' * 100_000)
        view = memoryview(buffer)[:10]
        self.assertTrue(cache.put(self.key(1), view))
        view.release()
        buffer.extend(b'more')  # raises BufferError while any view of it is still exported
        buffer[:10] = b'w' * 10
        self.assertEqual(cache.get(self.key(1)), b'q' * 10)
        self.assertTrue(cache.put(self.key(2), bytearray(b'm' * 5)))
        self.assertEqual(cache.stats()['bytes'], 15)
        self.assert_accounted(cache)

    def test_concurrent_use_keeps_exact_accounting_and_close_ends_it(self):
        cache = self.cache(budget=50_000, entry_max=5_000, max_entries=40)
        failures, start = [], threading.Barrier(9)

        def worker(seed):
            rng = random.Random(seed)
            start.wait()
            try:
                for _ in range(3000):
                    key = self.key(rng.randrange(80))
                    if rng.random() < 0.6:
                        cache.put(key, bytes([seed]) * rng.randrange(1, 6000))
                    else:
                        value = cache.get(key)
                        if value is not None and len(set(value)) != 1:
                            failures.append('torn value')
            except Exception as error:  # noqa: BLE001 - reported below
                failures.append(repr(error))

        threads = [threading.Thread(target=worker, args=(seed,)) for seed in range(8)]
        for thread in threads:
            thread.start()
        start.wait()
        for _ in range(200):
            self.assert_accounted(cache)
        cache.close()
        for thread in threads:
            thread.join(30)
        self.assertFalse(failures)
        self.assertEqual(cache.stats(), {'entries': 0, 'bytes': 0, 'budget': 50_000, 'maxEntries': 40, 'closed': True})
        self.assertFalse(cache.put(self.key(1), b'after close'))
        self.assertIsNone(cache.get(self.key(1)))
        self.assert_accounted(cache)

    def test_preview_service_stays_within_its_budget_and_touches_no_files(self):
        """Through BrowseSources: decoded previews are cached in memory within the budget."""
        base = scratch()
        self.addCleanup(shutil.rmtree, base, ignore_errors=True)
        root = base / 'granted'
        root.mkdir()
        for index in range(6):
            png(root / f'c{index}.png', (300, 300), (index * 40, 0, 0))
        from rag_worker.browse_locations import LocationRegistry
        from rag_worker.browse_sources import BrowseSources
        registry = LocationRegistry()
        self.addCleanup(registry.close)
        sources = BrowseSources(registry, budget=4000)
        st = root.stat()
        location = registry.grant(str(root), str(st.st_dev), str(st.st_ino))['locationId']
        deadline = time.monotonic() + 10
        while registry.state(location)['discovery'] == 'running' and time.monotonic() < deadline:
            time.sleep(0.01)
        before = tree_state(base)
        for row in registry.page(location, None, 250)['items']:
            data, mime = sources.preview(row['locationId'], row['itemId'], row['revision'])
            self.assertEqual(mime, 'image/jpeg')
            self.assertLessEqual(sources.cache.stats()['bytes'], 4000)
            self.assert_accounted(sources.cache)
        self.assertEqual(tree_state(base), before)
        sources.close()
        self.assertEqual(sources.cache.stats()['entries'], 0)


def make_media(folder):
    """Synthetic media made from the teaching fixtures with the bundled ffmpeg (hidden, no input)."""
    folder.mkdir(parents=True, exist_ok=True)
    from PIL import Image
    cover = folder.parent / 'cover-art.jpg'  # the bundled ffmpeg has no PNG decoder
    Image.new('RGB', (64, 64), 'navy').save(cover, quality=80)
    shutil.copyfile(WALK, folder / 'walk.mp4')
    shutil.copyfile(BRIEF, folder / 'brief.m4a')
    shutil.copyfile(WALK, folder / 'video.m4a')   # audio and video named as sound
    shutil.copyfile(BRIEF, folder / 'audio.mp4')  # sound only named as video
    jobs = {
        'clip.mov': ['-i', WALK, '-c', 'copy', '-f', 'mov'],
        'cover.m4a': ['-i', BRIEF, '-i', cover, '-map', '0', '-map', '1', '-c', 'copy', '-disposition:v:0', 'attached_pic', '-f', 'ipod'],
        'clip.mkv': ['-i', WALK, '-c', 'copy', '-f', 'matroska'],
        'sound.mkv': ['-i', BRIEF, '-vn', '-c', 'copy', '-f', 'matroska'],
        'sound.webm': ['-i', BRIEF, '-vn', '-c:a', 'opus', '-strict', '-2', '-ac', '2', '-ar', '48000', '-f', 'webm'],
        'clip.avi': ['-i', WALK, '-c:v', 'mpeg4', '-c:a', 'pcm_s16le', '-f', 'avi'],
        'sound.avi': ['-i', BRIEF, '-vn', '-c:a', 'pcm_s16le', '-f', 'avi'],
        'tone.ogg': ['-i', BRIEF, '-vn', '-c:a', 'flac', '-f', 'ogg'],
    }
    for name, arguments in jobs.items():
        subprocess.run([str(BUNDLED_FFMPEG), '-nostdin', '-v', 'error', '-y', *map(str, arguments), str(folder / name)],
                       stdin=subprocess.DEVNULL, capture_output=True, check=True, timeout=60,
                       env={'PATH': '/usr/bin:/bin', 'LANG': 'C'})
    shutil.copyfile(folder / 'cover.m4a', folder / 'cover.mp4')
    shutil.copyfile(folder / 'tone.ogg', folder / 'tone-named.mkv')


@unittest.skipUnless(HAVE_TEACHING_MEDIA, 'teaching media not present')
class StreamKindTests(BrowseFixture):
    """Finding 4: mixed containers are admitted by their streams, never by their name."""

    ACCEPTED = {'walk.mp4': 'video/mp4', 'brief.m4a': 'audio/mp4', 'clip.mov': 'video/quicktime', 'cover.m4a': 'audio/mp4',
                'clip.mkv': 'video/x-matroska', 'clip.avi': 'video/x-msvideo', 'tone.ogg': 'audio/ogg'}
    WRONG_KIND = ('video.m4a', 'audio.mp4', 'cover.mp4', 'sound.mkv', 'sound.webm', 'sound.avi')

    def setUp(self):
        require_tool(self, 'bundled ffmpeg', BUNDLED_FFMPEG)
        probe = require_tool(self, 'bundled ffprobe', BUNDLED_FFPROBE)
        super().setUp()
        make_media(self.root / 'media')
        from rag_worker.browse_sources import BrowseSources
        self.sources = BrowseSources(self.registry, ffprobe=probe)
        self.location = self.grant()['locationId']
        self.complete(self.location)
        self.found = {item['name']: item for item in self.items(self.location) if item['folder'] == 'media'}

    def ref(self, name):
        item = self.found[name]
        return item['locationId'], item['itemId'], item['revision']

    def refused(self, name, offset=16):
        from rag_worker.browse_locations import BrowseError
        with self.assertRaises(BrowseError) as caught:
            self.sources.read(*self.ref(name), offset, 64)
        return caught.exception

    def test_genuine_media_keeps_its_detected_type_at_every_offset(self):
        for name, mime in self.ACCEPTED.items():
            content = (self.root / 'media' / name).read_bytes()
            for offset in (0, 16, len(content) // 2, len(content) - 8):
                with self.subTest(name=name, offset=offset):
                    chunk = self.sources.read(*self.ref(name), offset, 64)
                    self.assertEqual(chunk['mime'], mime)
                    self.assertEqual(base64.b64decode(chunk['data']), content[offset:offset + 64])

    def test_sound_and_video_named_as_the_other_kind_are_refused(self):
        for name in self.WRONG_KIND:
            for offset in (0, 16, 50_000):
                with self.subTest(name=name, offset=offset):
                    error = self.refused(name, offset)
                    self.assertEqual(error.status, 415)
                    self.assertIn('different kind of media', error.detail)
        self.assertEqual(self.refused('tone-named.mkv').status, 415)  # Ogg is not a video container here

    def test_without_the_probe_mixed_containers_are_refused_as_unconfirmed(self):
        from rag_worker.browse_sources import BrowseSources
        for tool in (None, '', 'ffprobe', str(self.root / 'missing' / 'ffprobe')):
            self.sources = BrowseSources(self.registry, ffprobe=tool)
            for name in ('walk.mp4', 'brief.m4a', 'clip.mkv', 'tone.ogg'):
                with self.subTest(tool=tool, name=name):
                    error = self.refused(name)
                    self.assertEqual(error.status, 415)
                    self.assertIn('could not confirm', error.detail)
        (self.root / 'media' / 'tone.wav').write_bytes(access_wav())
        location = self.grant()['locationId']
        self.complete(location)
        wav = next(item for item in self.items(location) if item['name'] == 'tone.wav')
        self.assertEqual(self.sources.read(wav['locationId'], wav['itemId'], wav['revision'], 0, 16)['mime'], 'audio/wav')

    def test_an_unchanged_revision_probes_once_but_every_range_rechecks_the_revision(self):
        # Verified probes are cached per item revision, so the second range of an
        # unchanged file reuses the first probe. The revision is still re-checked on
        # every read, so a modified file is refused (409) rather than served from cache.
        from rag_worker import browse_sources, source_handles
        calls, real = [], source_handles.probe_media

        def recording(handle, ffprobe, **options):
            st = os.fstat(handle.fileno())
            calls.append(((st.st_dev, st.st_ino), options['cancelled']()))
            return real(handle, ffprobe, **options)

        with patch.object(browse_sources, 'probe_media', recording):
            self.sources.read(*self.ref('walk.mp4'), 0, 64)
            self.sources.read(*self.ref('walk.mp4'), 4096, 64)
        walk = access.identity(self.root / 'media' / 'walk.mp4')
        self.assertEqual(calls, [(walk, False)])
        with open(self.root / 'media' / 'walk.mp4', 'ab') as stream:
            stream.write(b'\x00' * 8)
        from rag_worker.browse_locations import BrowseError
        with self.assertRaises(BrowseError) as caught:
            self.sources.read(*self.ref('walk.mp4'), 0, 64)
        self.assertEqual(caught.exception.status, 409)

    def test_the_probe_is_cancelled_when_the_grant_ends(self):
        from rag_worker import browse_sources
        from rag_worker.browse_locations import BrowseError
        from rag_worker.source_handles import SourceRefused
        seen = []

        def revoking(handle, ffprobe, **options):
            self.registry.revoke(self.location)
            seen.append(options['cancelled']())
            raise SourceRefused('cancelled')

        with patch.object(browse_sources, 'probe_media', revoking):
            with self.assertRaises(BrowseError) as caught:
                self.sources.read(*self.ref('walk.mp4'), 0, 64)
        self.assertEqual(seen, [True])
        self.assertEqual(caught.exception.status, 409)


def access_wav():
    from tests.test_browse_access import wav_bytes as wav
    return wav()


@unittest.skipUnless(HAVE_TEACHING_MEDIA, 'teaching media not present')
class EngineStreamKindTests(unittest.TestCase):
    """Finding 4 through the real engine route with its configured bundled ffprobe."""

    def test_engine_read_route_admits_media_by_streams(self):
        probe = require_tool(self, 'bundled ffprobe', BUNDLED_FFPROBE)
        run = access.EngineRouteTests.run_engine
        base, output = run(self, '''
            import shutil
            base = Path(os.environ['TEST_BASE'])
            folder = base / 'granted' / 'kinds'
            folder.mkdir()
            walk, brief = Path(os.environ['TEST_WALK']), Path(os.environ['TEST_BRIEF'])
            for name, source in (('walk.mp4', walk), ('brief.m4a', brief), ('video.m4a', walk), ('audio.mp4', brief)):
                shutil.copyfile(source, folder / name)
            location = grant(base / 'granted').json()['locationId']
            settle(location)
            rows = {row['name']: row for row in get(f'/api/browse/locations/{location}/items', limit=250).json()['items']}
            outcome = {}
            for name in ('walk.mp4', 'brief.m4a', 'video.m4a', 'audio.mp4'):
                response = get(f"/api/browse/items/{location}/{rows[name]['itemId']}/read", revision=rows[name]['revision'], offset=16, length=64)
                outcome[name] = [response.status_code, response.json().get('mime')]
            print(json.dumps(outcome))
        ''', extra={'SESSION_SEARCH_FFPROBE': probe, 'TEST_WALK': str(WALK), 'TEST_BRIEF': str(BRIEF)})
        outcome = json.loads(output.strip().splitlines()[-1])
        self.assertEqual(outcome, {'walk.mp4': [200, 'video/mp4'], 'brief.m4a': [200, 'audio/mp4'],
                                   'video.m4a': [415, None], 'audio.mp4': [415, None]})


class StopAdmissionTests(unittest.TestCase):
    """Finding 5: a page's demand cannot override a concurrent stop or start after close."""

    def setUp(self):
        self.base = scratch()
        self.addCleanup(shutil.rmtree, self.base, ignore_errors=True)
        self.root = self.base / 'tree'
        self.root.mkdir()
        for index in range(10):
            (self.root / f'{index}.txt').write_bytes(b'x')

    def registry(self, batch_items=3):
        from rag_worker.browse_locations import LocationRegistry
        registry = LocationRegistry(batch_items=batch_items)
        self.addCleanup(registry.close)
        st = self.root.stat()
        location = registry.grant(str(self.root), str(st.st_dev), str(st.st_ino))['locationId']
        return registry, location

    def settle(self, registry, location):
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            state = registry.state(location)
            if state['discovery'] not in ('running', 'stopping'):
                return state
            time.sleep(0.002)
        self.fail('discovery did not settle')

    def held_demand(self, registry, location, between):
        """Pages to the end of a paused batch; `between()` runs after the page has decided to
        continue and before that continuation is admitted (a deterministic barrier)."""
        demand, done, real = threading.Event(), threading.Event(), registry._continue

        def delayed(*args, **kwargs):
            if demand.is_set():  # only the page's own continuation is held; the actor's calls pass
                return real(*args, **kwargs)
            demand.set()
            self.assertTrue(done.wait(5))
            return real(*args, **kwargs)

        def actor():
            self.assertTrue(demand.wait(5))
            try:
                between()
            finally:
                done.set()

        thread = threading.Thread(target=actor)
        thread.start()
        with patch.object(registry, '_continue', delayed):
            page = registry.page(location, None, 250)
        thread.join(5)
        self.assertFalse(thread.is_alive())
        self.assertTrue(demand.is_set(), 'paging did not ask for the next batch')
        return page

    def test_a_concurrent_stop_voids_the_pending_demand(self):
        registry, location = self.registry()
        self.assertEqual(self.settle(registry, location)['foundCount'], 3)
        replies = []
        self.held_demand(registry, location, lambda: replies.append(registry.stop(location)))
        self.assertEqual((replies[0]['discovery'], replies[0]['foundCount'], replies[0]['limitReached']), ('stopped', 3, False))
        after = self.settle(registry, location)
        self.assertEqual((after['foundCount'], after['discovery'], after['limitReached']), (3, 'stopped', False),
                         'paging resumed discovery after a person stopped it')
        # Paging again still does not continue a person's stop; explicit resume does.
        registry.page(location, None, 250)
        self.assertEqual(self.settle(registry, location)['foundCount'], 3)
        registry.resume(location)
        self.assertEqual(self.settle(registry, location)['foundCount'], 6)
        rows, cursor = [], None
        while True:  # repeated batches continue on demand to the end
            page = registry.page(location, cursor, 250)
            rows += page['items']
            if page['cursor'] is None:
                break
            if not page['items']:
                time.sleep(0.005)
            cursor = page['cursor']
        self.assertEqual(sorted(row['name'] for row in rows), sorted(f'{index}.txt' for index in range(10)))
        self.assertEqual(len({row['itemId'] for row in rows}), 10)
        self.assertTrue(registry.state(location)['inventoryComplete'])

    def test_a_demand_from_an_earlier_pause_does_not_continue_a_later_one(self):
        registry, location = self.registry()
        self.settle(registry, location)

        def stop_then_resume():
            registry.stop(location)
            registry.resume(location)
            self.assertEqual(self.settle(registry, location)['foundCount'], 6)

        self.held_demand(registry, location, stop_then_resume)
        after = self.settle(registry, location)
        self.assertEqual((after['foundCount'], after['limitReached']), (6, True), 'a stale demand continued a later batch')

    def test_nothing_starts_after_close(self):
        registry, location = self.registry()
        self.settle(registry, location)
        workers = lambda: {thread for thread in threading.enumerate() if thread.name == 'mediawell-browse-discovery'}
        earlier = workers()
        self.held_demand(registry, location, lambda: registry.close(timeout=0.5))
        self.assertFalse(workers() - earlier, 'a discovery worker started after close')

    def test_stop_and_demand_race_repeatedly_without_overriding_the_stop(self):
        for attempt in range(30):
            registry, location = self.registry(batch_items=2)
            self.settle(registry, location)
            start = threading.Barrier(2)

            def pager():
                start.wait()
                registry.page(location, None, 250)

            thread = threading.Thread(target=pager)
            thread.start()
            start.wait()
            reply = registry.stop(location)
            thread.join(5)
            after = self.settle(registry, location)
            if reply['discovery'] == 'stopped' and not reply['limitReached']:
                # The stop was committed first or the run it raced was cancelled.
                self.assertLessEqual(after['foundCount'], reply['foundCount'] + 2, attempt)
            time.sleep(0.01)
            final = registry.state(location)
            self.assertEqual(final['foundCount'], after['foundCount'], f'attempt {attempt}: discovery resumed after a stop')
            registry.close()


if __name__ == '__main__':
    unittest.main()
