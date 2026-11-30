"""Vault tag browsing through generated originals and canonical records."""
import base64
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
import wave

from rag_worker.vault_record import RecordStore
from rag_worker.vault_tag_browse import TagBrowseUnavailable, page_tags, read_tag_membership


PICTURES = '1' * 32
OTHER = '2' * 32
EXACT = ('To quote', 'to quote', 'Žluťoučký kůň', '資料')
PNG = base64.b64decode(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN7sAAAAASUVORK5CYII='
)


def write_original(path):
    if path.suffix == '.wav':
        with wave.open(str(path), 'wb') as recording:
            recording.setparams((1, 2, 8000, 0, 'NONE', 'not compressed'))
            recording.writeframes(b'\x00\x00' * 80)
    elif path.suffix == '.png':
        path.write_bytes(PNG)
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
