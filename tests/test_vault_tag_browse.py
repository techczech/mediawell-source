"""Vault tag browsing through generated originals and canonical records."""
import base64
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
import wave

from rag_worker.vault_record import RecordStore
from rag_worker.vault_tag_browse import read_tag_membership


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
