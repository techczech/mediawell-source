"""Verified kept copies, entirely under the checkout's ignored output."""
import hashlib
from pathlib import Path
import tempfile
import unittest
from unittest import mock
import wave

from PIL import Image

from rag_worker import kept_copy
from rag_worker.vault_record import RecordStore
from tests.test_task_runner import Base, ONE, TWO, spec, write


def identity(path):
    found = path.stat()
    return {'path': str(path), 'device': str(found.st_dev), 'inode': str(found.st_ino)}


def digests(folder):
    return {item.relative_to(folder).as_posix(): hashlib.sha256(item.read_bytes()).hexdigest()
            for item in folder.rglob('*') if item.is_file() and not item.is_symlink()}


class KeptCopyTests(Base):
    def setUp(self):
        super().setUp()
        self.support = self.base_path / 'support'
        self.support.mkdir(mode=0o700)
        Image.new('RGB', (12, 12), 'navy').save(self.one / 'picture.png')
        write(self.one, 'nested/letter.pdf', b'%PDF-1.4\n%%EOF\n')
        with wave.open(str(self.one / 'voice.wav'), 'wb') as audio:
            audio.setparams((1, 2, 8000, 0, 'NONE', 'not compressed'))
            audio.writeframes(b'\0\0' * 80)
        write(self.one, 'note.txt')
        write(self.two, 'private.txt')
        (self.one / 'link').symlink_to(self.two)
        self.before = digests(self.one)

    def test_copy_is_verified_and_beside_record_is_written_by_a_task(self):
        progress = []
        kept = kept_copy.copy_folder(identity(self.one), identity(self.support), TWO, progress.append)
        copied = Path(kept['path'])
        self.assertEqual(digests(copied), self.before)
        self.assertEqual(digests(self.one), self.before)
        self.assertEqual(progress[-1]['files'], len(self.before))
        place = self.place()
        source, _other = place.folders
        copied_folder = {**identity(copied), 'id': TWO, 'placement': 'beside'}
        from dataclasses import replace
        place = replace(place, folders=(source, copied_folder))
        from rag_worker.task_runner import handle, run_items, vault_store
        task = handle(self.manager, place, 'create', {'spec': spec(scope={'type': 'item', 'path': f'{TWO}/note.txt'})})
        run = handle(self.manager, place, 'run', {'taskId': task['id']})
        with vault_store(place) as store:
            run_items(store, run['runId'], lambda: False, lambda **_: None)
            self.assertEqual([row.path for row in store.rebuild()], [f'{TWO}/note.txt'])
            self.assertEqual(len(list(store.originals())), 8)
        self.assertTrue((copied / 'note.txt.md').is_file())
        self.assertFalse((self.record / TWO / 'note.txt.md').exists())
        self.assertEqual(digests(self.one), self.before)

    def test_space_and_interruption_leave_no_registered_or_complete_copy(self):
        with mock.patch.object(kept_copy, 'free_bytes', return_value=0):
            with self.assertRaisesRegex(kept_copy.CopyError, 'space'):
                kept_copy.copy_folder(identity(self.one), identity(self.support), TWO, lambda _: None)
        self.assertFalse((self.support / 'kept-copies').exists())

        def interrupted(progress):
            if progress['files'] == 2:
                raise kept_copy.CopyError('Interrupted')

        with self.assertRaisesRegex(kept_copy.CopyError, 'Interrupted'):
            kept_copy.copy_folder(identity(self.one), identity(self.support), TWO, interrupted)
        self.assertEqual(list((self.support / 'kept-copies').iterdir()), [])
        self.assertEqual(digests(self.one), self.before)


if __name__ == '__main__':
    unittest.main()
