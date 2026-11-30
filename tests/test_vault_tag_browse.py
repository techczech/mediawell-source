"""Vault tag browsing through generated originals and canonical records."""
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest import mock
import wave

from PIL import Image

from rag_worker import vault_tag_browse
from rag_worker.vault_record import RecordStore
from rag_worker.vault_tag_browse import (
    TAG_QUERY_TIMEOUT_SECONDS, CheckedDirectory, TagBrowseInterrupted, TagBrowseRefused, TagBrowseStale, TagBrowseUnavailable,
    TagFolder, VaultTagScope, page_tags, query_vault_tags, read_tag_membership,
)


PICTURES = '1' * 32
OTHER = '2' * 32
EXACT = ('To quote', 'to quote', 'Žluťoučký kůň', '資料')


def write_original(path):
    if path.suffix == '.wav':
        with wave.open(str(path), 'wb') as recording:
            recording.setparams((1, 2, 8000, 0, 'NONE', 'not compressed'))
            recording.writeframes(b'\x00\x00' * 80)
    elif path.suffix == '.png':
        Image.new('RGB', (1, 1), 'blue').save(path)
    else:
        path.write_text('A generated document.\n', encoding='utf-8')


def save_item(store, folder_id, source, name, tags, *, model_tag=None):
    write_original(source / name)
    path = f'{folder_id}/{name}'
    record = store.create(store.identify(path))
    record.set_tags(tags)
    if model_tag:
        proposal = record.propose('tags', model_tag, model='example', instruction_version='v1',
                                  input_digest=record.meta['fingerprint'])
        record.accept_proposal(proposal)
    store.save(record)
    return path


def file_state(root):
    return {
        path.relative_to(root): (path.read_bytes(), path.stat().st_mtime_ns, path.stat().st_ino)
        for path in root.rglob('*') if path.is_file()
    }


def location(path):
    observed = path.stat()
    return CheckedDirectory(str(path), observed.st_dev, observed.st_ino)


class VaultTagBrowseTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory(prefix='vt-')
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()

    def folder(self, name):
        path = self.root / name
        path.mkdir()
        return path

    def store(self, record, sources, *, beside=()):
        store = RecordStore.for_vault(record, sources, beside_folders=beside)
        self.addCleanup(store.close)
        return store

    def generated_records(self, count):
        central, source = self.folder('record'), self.folder('generated')
        writer = self.store(central, {PICTURES: source})
        seed = save_item(writer, PICTURES, source, '000000.txt', ['Shared'])
        seed_record = central / writer.record_file(seed)
        template = seed_record.read_bytes()
        for number in range(1, count):
            name = f'{number:06d}.txt'
            (source / name).write_text('A generated document.\n', encoding='utf-8')
            (seed_record.parent / (name + '.md')).write_bytes(template.replace(b'000000.txt', name.encode()))
        return writer, VaultTagScope('a' * 32, 1, location(central), (TagFolder(PICTURES, location(source)),))

    def test_large_cold_walk_stops_before_advancing_after_interruption(self):
        count, stop_after = 512, 17
        _, initial = self.generated_records(count)
        with mock.patch.object(RecordStore, 'rebuild') as rebuild:
            with self.assertRaisesRegex(TagBrowseInterrupted, 'cancelled'):
                query_vault_tags(lambda: initial, cancelled=lambda: True)
            rebuild.assert_not_called()

        rebuild = RecordStore.rebuild
        for interruption, error in (('cancelled', TagBrowseInterrupted), ('deadline', TagBrowseInterrupted),
                                    ('grant', TagBrowseStale)):
            with self.subTest(interruption=interruption):
                scope, cancelled, now = initial, False, 0.0
                steps = 0
                closed = False

                def interrupt(store):
                    nonlocal scope, cancelled, now, steps, closed
                    try:
                        for row in rebuild(store):
                            steps += 1
                            if steps == stop_after:
                                if interruption == 'cancelled':
                                    cancelled = True
                                elif interruption == 'deadline':
                                    now += TAG_QUERY_TIMEOUT_SECONDS
                                else:
                                    scope = replace(scope, generation=2, folders=(TagFolder(PICTURES),))
                            yield row
                    finally:
                        closed = True

                with mock.patch.object(RecordStore, 'rebuild', interrupt):
                    with self.assertRaisesRegex(error, {'cancelled': 'cancelled', 'deadline': 'time limit',
                                                       'grant': 'access changed'}[interruption]):
                        query_vault_tags(lambda: scope, tag='Shared', cancelled=lambda: cancelled, clock=lambda: now)
                self.assertEqual(steps, stop_after)
                self.assertTrue(closed)

        result = query_vault_tags(lambda: initial, tag='Shared')
        self.assertEqual((result['status'], result['matches']), ('complete', count))

    def test_verified_count_and_pages_reuse_one_walk_until_the_records_or_scope_change(self):
        count = 2048
        writer, scope = self.generated_records(count)
        current = lambda: scope
        rebuild = RecordStore.rebuild
        with mock.patch.object(RecordStore, 'rebuild', autospec=True, side_effect=rebuild) as walk:
            counts = query_vault_tags(current)
            self.assertEqual(counts['tags'], [{'tag': 'Shared', 'total': count, 'notChecked': 0}])
            pages = [query_vault_tags(current, tag='Shared', limit=3)]
            for _ in range(3):
                pages.append(query_vault_tags(current, tag='Shared', limit=3, cursor=pages[-1]['nextCursor']))
            self.assertEqual(walk.call_count, 1)
        expected = [f'{PICTURES}/{number:06d}.txt' for number in range(12)]
        self.assertEqual([row['path'] for page in pages for row in page['items']], expected)

        with mock.patch.object(vault_tag_browse, '_MAX_CACHED_BYTES', 0):
            with mock.patch.object(vault_tag_browse, '_TAG_CACHE', vault_tag_browse._TagCache()):
                for index, page in enumerate(pages):
                    cursor = pages[index - 1]['nextCursor'] if index else None
                    self.assertEqual(query_vault_tags(current, tag='Shared', limit=3, cursor=cursor), page)

        # An in-place edit changes the record without changing its folder stamp or tag membership.
        record = writer.root / writer.record_file(expected[-1])
        folder_mtime = record.parent.stat().st_mtime_ns
        with record.open('ab') as stream:
            stream.write(b'\nAn invented note.\n')
        self.assertEqual(record.parent.stat().st_mtime_ns, folder_mtime)
        with self.assertRaises(TagBrowseStale):
            query_vault_tags(current, tag='Shared', limit=3, cursor=pages[0]['nextCursor'])
        first = query_vault_tags(current, tag='Shared', limit=3)
        self.assertEqual(first['items'], pages[0]['items'])
        self.assertNotEqual(first['nextCursor'], pages[0]['nextCursor'])

        original = scope
        scope = None
        with self.assertRaises(TagBrowseRefused):
            query_vault_tags(current, tag='Shared', limit=3, cursor=first['nextCursor'])
        scope = replace(original, generation=2)
        with self.assertRaises(TagBrowseStale):
            query_vault_tags(current, tag='Shared', limit=3, cursor=first['nextCursor'])
        reopened = query_vault_tags(current, tag='Shared', limit=3)
        scope = replace(scope, generation=3, folders=(TagFolder(PICTURES),))
        with self.assertRaises(TagBrowseStale):
            query_vault_tags(current, tag='Shared', limit=3, cursor=reopened['nextCursor'])
        self.assertEqual(query_vault_tags(current)['tags'], [])

    def test_oversized_receipt_can_page_cold_without_retaining_a_snapshot(self):
        _, scope = self.generated_records(64)
        current = lambda: scope
        rebuild = RecordStore.rebuild
        with mock.patch.object(vault_tag_browse, '_MAX_CACHED_BYTES', 1024):
            with mock.patch.object(RecordStore, 'rebuild', autospec=True, side_effect=rebuild) as walk:
                first = query_vault_tags(current, tag='Shared', limit=1)
                second = query_vault_tags(current, tag='Shared', limit=1, cursor=first['nextCursor'])
                self.assertEqual(walk.call_count, 2)
        self.assertEqual(first['matches'], 64)
        self.assertEqual(second['matches'], 64)
        self.assertNotEqual(first['items'], second['items'])

    def test_reads_person_tags_across_placements_and_one_vault_only(self):
        record, pictures, kept = (self.folder(name) for name in ('record', 'pictures', 'kept'))
        store = self.store(record, {PICTURES: pictures, OTHER: kept}, beside=[OTHER])
        image = save_item(store, PICTURES, pictures, 'one.png', EXACT, model_tag='Model only')
        document = save_item(store, OTHER, kept, 'one.txt', [EXACT[0]])
        recording = save_item(store, OTHER, kept, 'one.wav', [EXACT[0]])
        model_only = save_item(store, PICTURES, pictures, 'model.png', [], model_tag='Model only')
        self.assertEqual(store.load(model_only).row(store.record_file(model_only)).machine_tags, ('Model only',))

        # Same item path and even the same original in a second vault can have different tags.
        second = self.store(self.folder('second-record'), {PICTURES: pictures})
        linked = second.create(second.identify(image))
        linked.set_tags([EXACT[0], 'Other vault only'])
        second.save(linked)

        # A separately owned folder tree can also still be present in the record root.
        former = '3' * 32
        obsolete = self.store(record, {former: self.folder('former')})
        save_item(obsolete, former, self.root / 'former', 'old.txt', ['Former member'])
        before = file_state(self.root)

        reopened = self.store(record, {PICTURES: pictures, OTHER: kept}, beside=[OTHER])
        membership = read_tag_membership(reopened, (PICTURES, OTHER))
        self.assertEqual(membership.unreadable, 0)
        self.assertEqual(
            [(item.path, item.kind, item.tags) for item in membership.items],
            [(image, 'image', EXACT), (document, 'text', (EXACT[0],)), (recording, 'audio', (EXACT[0],))],
        )
        self.assertEqual(file_state(self.root), before)

    def test_counts_match_pages_and_keep_readable_away_items_separate(self):
        central, pictures, others = (self.folder(name) for name in ('record', 'pictures', 'others'))
        away_id = '3' * 32
        away = self.folder('away')
        members = {PICTURES: pictures, OTHER: others, away_id: away}
        writer = self.store(central, members)
        tag = EXACT[0]
        photo_paths = [save_item(writer, PICTURES, pictures, f'{i}.png', [tag]) for i in range(3)]
        doc = save_item(writer, OTHER, others, 'one.txt', EXACT)
        rec = save_item(writer, OTHER, others, 'one.wav', [tag])
        save_item(writer, away_id, away, 'one.txt', [tag])
        save_item(writer, away_id, away, 'one.wav', [tag, 'Away only'])

        # RecordStore's writer deduplicates. Existing hand-authored YAML can repeat a tag.
        record_file = central / writer.record_file(photo_paths[0])
        data = record_file.read_text(encoding='utf-8')
        record_file.write_text(data.replace('- To quote\n', '- To quote\n  - To quote\n'), encoding='utf-8')
        self.assertEqual(writer.load(photo_paths[0]).tags, [tag, tag])
        before = file_state(self.root)

        def collect(membership, kinds=None):
            paths, offset = [], 0
            while offset is not None:
                page = page_tags(membership, tag=tag, kinds=kinds, offset=offset, limit=2)
                paths.extend(item['path'] for item in page['items'])
                self.assertLessEqual(len(page['items']), 2)
                offset = page['nextOffset']
            self.assertEqual(page['matches'], len(paths))
            self.assertEqual(len(set(paths)), len(paths))
            return paths, page

        full = read_tag_membership(writer, members)
        all_paths, full_page = collect(full)
        self.assertEqual(len(all_paths), 7)
        self.assertEqual(full_page['status'], 'complete')

        # The source is away but its mirrored record root remains available.
        away.rename(self.root / 'disconnected')
        reader = self.store(central, {PICTURES: pictures, OTHER: others})
        partial = read_tag_membership(reader, members)
        paths, page = collect(partial)
        self.assertEqual(paths, [*photo_paths, doc, rec])
        self.assertEqual(page['status'], 'incomplete')
        self.assertEqual(page['unavailableFolders'], [away_id])
        self.assertEqual(page['notChecked'], {away_id: 2})
        self.assertEqual({entry['tag']: (entry['total'], entry['notChecked']) for entry in page['tags']},
                         {tag: (7, 2), EXACT[1]: (1, 0), EXACT[2]: (1, 0), EXACT[3]: (1, 0),
                          'Away only': (1, 1)})
        self.assertEqual({kind: count for kind, count in page['byKind'].items() if count},
                         {'image': 3, 'text': 1, 'audio': 1})
        filtered, audio = collect(partial, ('audio',))
        self.assertEqual(filtered, [rec])
        self.assertEqual(audio['notChecked'], {away_id: 1})
        self.assertEqual(audio['byKind'], page['byKind'])

        (self.root / 'disconnected').rename(away)
        self.assertEqual(file_state(self.root), before)

    def test_corrupt_and_unavailable_records_are_distinguished_from_an_empty_vault(self):
        central, pictures = self.folder('record'), self.folder('pictures')
        store = self.store(central, {PICTURES: pictures})
        empty = page_tags(read_tag_membership(store, (PICTURES,)))
        self.assertEqual((empty['status'], empty['tags']), ('complete', []))

        bad = save_item(store, PICTURES, pictures, 'bad.png', ['Unreadable'])
        (central / store.record_file(bad)).write_bytes(b'broken record')
        corrupt = page_tags(read_tag_membership(store, (PICTURES,)))
        self.assertEqual((corrupt['status'], corrupt['recordProblems'], corrupt['tags']), ('incomplete', 1, []))

        store.close()
        with self.assertRaises(TagBrowseUnavailable):
            read_tag_membership(store, (PICTURES,))

    def test_released_central_folder_loses_exclusive_and_shared_tags(self):
        central, here, away = (self.folder(name) for name in ('record', 'here', 'away'))
        writer = self.store(central, {PICTURES: here, OTHER: away})
        first = save_item(writer, PICTURES, here, 'a.txt', ['Shared'])
        second = save_item(writer, PICTURES, here, 'b.txt', ['Shared'])
        save_item(writer, OTHER, away, 'gone.txt', ['Shared', 'Away only'])
        away.rename(self.root / 'disconnected')
        scope = VaultTagScope('a' * 32, 1, location(central),
                              (TagFolder(PICTURES, location(here)), TagFolder(OTHER, granted_away=True)))
        current = lambda: scope
        page = query_vault_tags(current, tag='Shared', limit=1)
        self.assertEqual(page['items'][0]['path'], first)
        self.assertEqual(page['notChecked'], {OTHER: 1})
        self.assertEqual(page['tags'], [{'tag': 'Away only', 'total': 1, 'notChecked': 1},
                                        {'tag': 'Shared', 'total': 3, 'notChecked': 1}])
        cursor = page['nextCursor']
        self.assertIsNotNone(cursor)

        scope = replace(scope, generation=2, folders=(scope.folders[0], TagFolder(OTHER)))
        with self.assertRaises(TagBrowseStale):
            query_vault_tags(current, tag='Shared', limit=1, cursor=cursor)
        parse_item = RecordStore._parse_item

        parsed_folders = []

        def parse_granted(store, parts, raw):
            parsed_folders.append(parts[0])
            return parse_item(store, parts, raw)

        with mock.patch.object(RecordStore, '_parse_item', parse_granted):
            page = query_vault_tags(current, tag='Shared', limit=1)
        self.assertEqual(parsed_folders, [PICTURES, PICTURES])
        self.assertEqual((page['status'], page['unavailableFolders'], page['notChecked']), ('complete', [], {}))
        self.assertEqual(page['tags'], [{'tag': 'Shared', 'total': 2, 'notChecked': 0}])
        self.assertEqual(query_vault_tags(current, tag='Away only')['matches'], 0)
        self.assertEqual(query_vault_tags(current, tag='Shared', limit=1,
                                         cursor=page['nextCursor'])['items'][0]['path'], second)

    def test_engine_query_refreshes_records_and_refuses_stale_vault_or_record_pages(self):
        central, pictures, remote = (self.folder(name) for name in ('record', 'pictures', 'remote'))
        writer = self.store(central, {PICTURES: pictures, OTHER: remote})
        tag = EXACT[0]
        first = save_item(writer, PICTURES, pictures, 'a.png', EXACT)
        second = save_item(writer, PICTURES, pictures, 'b.png', [tag])
        distant = save_item(writer, OTHER, remote, 'a.wav', [tag])

        def here(generation, record=central):
            return VaultTagScope('a' * 32, generation, location(record),
                                 (TagFolder(PICTURES, location(pictures)), TagFolder(OTHER, granted_away=True)))

        remote.rename(self.root / 'disconnected')
        scope = here(1)
        current = lambda: scope
        original_state = file_state(self.root)
        page = query_vault_tags(current, tag=tag, limit=1)
        cursor = page['nextCursor']
        self.assertEqual(page['notChecked'], {OTHER: 1})
        self.assertEqual(page['items'][0]['path'], first)
        self.assertEqual(query_vault_tags(current, tag=tag, limit=1, cursor=cursor)['items'][0]['path'], second)
        # The query reopens the store and rebuilds without any durable index or write.
        self.assertEqual(query_vault_tags(current, tag=tag, limit=1), page)
        self.assertEqual(file_state(self.root), original_state)
        self.assertFalse(list(self.root.rglob('*.db')))

        other_root = self.folder('other-record')
        other = self.store(other_root, {PICTURES: pictures})
        item = other.create(other.identify(first))
        item.set_tags(['Other vault only'])
        other.save(item)
        scope = VaultTagScope('b' * 32, 2, location(other_root), (TagFolder(PICTURES, location(pictures)),))
        with self.assertRaises(TagBrowseStale):
            query_vault_tags(current, tag=tag, limit=1, cursor=cursor)
        self.assertEqual([item['tag'] for item in query_vault_tags(current)['tags']], ['Other vault only'])

        scope = here(3)
        current_page = query_vault_tags(current, tag=tag, limit=1)
        self.assertEqual(current_page['items'], page['items'])
        self.assertNotEqual(current_page['nextCursor'], cursor)
        scope = here(4, other_root)
        with self.assertRaises(TagBrowseStale):
            query_vault_tags(current, tag=tag, limit=1, cursor=current_page['nextCursor'])
        self.assertEqual(query_vault_tags(current, tag=tag)['items'], [])

        scope = here(5)
        current_page = query_vault_tags(current, tag=tag, limit=1)
        item = writer.load(first)
        item.set_tags(['Added later'])
        writer.save(item)
        fresh = query_vault_tags(current, tag='Added later')
        self.assertEqual([row['path'] for row in fresh['items']], [first])
        self.assertEqual(query_vault_tags(current, tag=tag)['matches'], 1)
        self.assertNotIn(EXACT[2], {entry['tag'] for entry in fresh['tags']})
        with self.assertRaises(TagBrowseStale):
            query_vault_tags(current, tag=tag, limit=1, cursor=current_page['nextCursor'])

        (self.root / 'disconnected').rename(remote)
        scope = VaultTagScope('a' * 32, 6, location(central),
                              (TagFolder(PICTURES, location(pictures)), TagFolder(OTHER, location(remote))))
        reconnected = query_vault_tags(current, tag=tag)
        self.assertEqual((reconnected['status'], reconnected['notChecked']), ('complete', {}))
        self.assertEqual([row['path'] for row in reconnected['items']], [second, distant])

    def test_engine_query_refuses_lock_and_access_changes_and_keeps_unreadable_sidecars_unknown(self):
        central, kept = (self.folder(name) for name in ('record', 'kept'))
        former = self.store(central, {OTHER: kept})
        path = save_item(former, OTHER, kept, 'one.txt', ['Old mirror'])
        writer = self.store(central, {OTHER: kept}, beside=[OTHER])
        item = writer.create(writer.identify(path))
        item.set_tags(['Kept tag'])
        writer.save(item)

        scope = VaultTagScope('a' * 32, 1, location(central), (TagFolder(OTHER, location(kept), beside=True),))
        current = lambda: scope
        self.assertEqual([row['path'] for row in query_vault_tags(current, tag='Kept tag')['items']], [path])
        # The grant is released even though the folder still exists. The old mirrored record is not canonical.
        scope = replace(scope, generation=2, folders=(TagFolder(OTHER, beside=True),))
        unchecked = query_vault_tags(current)
        self.assertEqual((unchecked['status'], unchecked['unavailableFolders'], unchecked['tags']),
                         ('complete', [], []))
        self.assertEqual(unchecked['notChecked'], {})
        scope = replace(scope, folders=(TagFolder(OTHER, beside=True, granted_away=True),))
        away = query_vault_tags(current)
        self.assertEqual((away['status'], away['tags'], away['notChecked']), ('incomplete', [], {OTHER: None}))

        scope = replace(scope, generation=3, locked=True)
        with mock.patch.object(RecordStore, 'rebuild', side_effect=AssertionError('locked read')):
            with self.assertRaises(TagBrowseRefused):
                query_vault_tags(current)
        scope = replace(scope, generation=4, locked=False, record=None)
        with self.assertRaises(TagBrowseUnavailable):
            query_vault_tags(current)

        scope = VaultTagScope('a' * 32, 5, location(central), (TagFolder(OTHER, location(kept), beside=True),))
        rebuild = RecordStore.rebuild

        def revoke_during_read(store):
            nonlocal scope
            for row in rebuild(store):
                scope = replace(scope, generation=6, locked=True)
                yield row

        with mock.patch.object(RecordStore, 'rebuild', revoke_during_read):
            with self.assertRaises(TagBrowseStale):
                query_vault_tags(current)

        # The trusted snapshot can lag a physical replacement at the same path.
        scope = VaultTagScope('a' * 32, 7, location(central), (TagFolder(OTHER, location(kept), beside=True),))

        def replace_record_root(store):
            yield from rebuild(store)
            central.rename(self.root / 'previous-record')
            central.mkdir()

        with mock.patch.object(RecordStore, 'rebuild', replace_record_root):
            with self.assertRaises(TagBrowseStale):
                query_vault_tags(current)
