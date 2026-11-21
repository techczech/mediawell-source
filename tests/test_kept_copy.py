"""Verified kept copies, entirely under the checkout's ignored output."""
import hashlib
import json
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
        # The record folder can be on the same missing disk as the original.
        self.record.rename(self.record.with_name('away-record'))
        reads = replace(place, record=None, folders=(copied_folder,), members=(ONE, TWO))
        states = handle(self.manager, reads, 'recordStates', {'paths': [f'{ONE}/note.txt', f'{TWO}/note.txt']})
        self.assertEqual(list(states), [f'{TWO}/note.txt'])
        kept_record = handle(self.manager, reads, 'itemRecord', {'path': f'{TWO}/note.txt'})
        self.assertTrue(kept_record['revision'])
        from rag_worker.task_runner import TaskError
        with self.assertRaisesRegex(TaskError, 'not connected'):
            handle(self.manager, reads, 'saveOrganisation', {})
        wrong = replace(reads, folders=(source,))
        with self.assertRaisesRegex(TaskError, 'not connected'):
            handle(self.manager, wrong, 'itemRecord', {'path': f'{ONE}/note.txt'})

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

    def test_update_replaces_exactly_changed_and_new_files_and_preserves_records(self):
        source, support = identity(self.one), identity(self.support)
        kept = kept_copy.copy_folder(source, support, TWO, lambda _: None)
        copied = Path(kept['path'])
        write(copied, 'note.txt.md', b'saved record')
        before_inode = (copied / 'picture.png').stat().st_ino
        write(self.one, 'note.txt', b'changed')
        write(self.one, 'nested/new.txt', b'added')
        before = digests(self.one)
        progress = []
        self.assertEqual(kept_copy.update_plan(source, support, TWO, kept)['total'], 2)

        def interrupt(reply):
            if reply['files'] == 1:
                raise kept_copy.CopyError('Interrupted')

        with self.assertRaisesRegex(kept_copy.CopyError, 'Interrupted'):
            kept_copy.update_copy(source, support, TWO, kept, interrupt)
        self.assertEqual(hashlib.sha256((copied / 'note.txt').read_bytes()).hexdigest(), self.before['note.txt'])
        self.assertFalse((copied / 'nested/new.txt').exists())

        kept_copy.update_copy(source, support, TWO, kept, progress.append)
        self.assertEqual(progress[-1]['files'], 2)
        self.assertEqual(kept_copy.update_plan(source, support, TWO, kept)['total'], 0)
        self.assertEqual((copied / 'picture.png').stat().st_ino, before_inode)
        self.assertEqual((copied / 'note.txt.md').read_bytes(), b'saved record')
        self.assertEqual({k: v for k, v in digests(copied).items() if k != 'note.txt.md'}, before)
        self.assertEqual(digests(self.one), before)

    def test_remove_unlinks_only_the_kept_copy_and_storage_counts_regular_files(self):
        support = identity(self.support)
        kept = kept_copy.copy_folder(identity(self.one), support, TWO, lambda _: None)
        copied = Path(kept['path'])
        (copied / 'original').symlink_to(self.one, target_is_directory=True)
        write(copied, 'note.txt.md', b'saved record')
        size = sum(item.stat().st_size for item in copied.rglob('*') if item.is_file() and not item.is_symlink())
        self.assertGreaterEqual(kept_copy.storage_folders(support)[0]['bytes'], size)
        kept_copy.remove_copy(support, TWO, kept)
        self.assertFalse(copied.parent.exists())
        self.assertEqual(digests(self.one), self.before)

    def test_update_keeps_the_persons_edit_under_an_unused_sibling_name(self):
        source, support = identity(self.one), identity(self.support)
        kept = kept_copy.copy_folder(source, support, TWO, lambda _: None)
        copied = Path(kept['path'])
        write(copied, 'note.txt', b'edited by the person')
        write(copied, 'note (edited copy).txt', b'keep this too')
        write(copied, 'note.txt.md', b'record of earlier verified bytes')
        write(self.one, 'note.txt', b'changed on original')
        snapshots = digests(self.one)
        result = kept_copy.update_copy(source, support, TWO, kept, lambda _: None)
        name = 'note (edited copy 2).txt'
        self.assertEqual(result, [name])
        self.assertEqual((copied / name).read_bytes(), b'edited by the person')
        self.assertEqual((copied / 'note (edited copy).txt').read_bytes(), b'keep this too')
        self.assertEqual((copied / 'note.txt').read_bytes(), b'changed on original')
        self.assertEqual((copied / 'note.txt.md').read_bytes(), b'record of earlier verified bytes')
        self.assertEqual(digests(self.one), snapshots)


    def test_update_plan_hashes_only_changed_files_and_can_be_cancelled(self):
        source, support = identity(self.one), identity(self.support)
        kept = kept_copy.copy_folder(source, support, TWO, lambda _: None)
        with mock.patch.object(kept_copy, 'digest_at', wraps=kept_copy.digest_at) as hashed:
            self.assertEqual(kept_copy.update_plan(source, support, TWO, kept)['total'], 0)
            self.assertEqual(hashed.call_count, 0)
            write(self.one, 'note.txt', b'changed')
            self.assertEqual(kept_copy.update_plan(source, support, TWO, kept)['total'], 1)
            self.assertEqual(hashed.call_count, 1)
        checks = 0

        def cancel():
            nonlocal checks
            checks += 1
            if checks >= 2:
                raise kept_copy.CopyError('Cancelled')

        with self.assertRaisesRegex(kept_copy.CopyError, 'Cancelled'):
            kept_copy.update_plan(source, support, TWO, kept, watch=cancel)
        self.assertEqual(digests(Path(kept['path'])), self.before)

    def test_copy_refuses_a_case_variant_of_its_storage_ancestor(self):
        source = self.base_path / 'CaseSource'
        source.mkdir()
        write(source, 'note.txt')
        alias = self.base_path / 'casesource'
        if not alias.exists():
            self.skipTest('The fixture disk is case-sensitive.')
        support = source / 'app-storage'
        support.mkdir(mode=0o700)
        with self.assertRaisesRegex(kept_copy.CopyError, 'separate'):
            kept_copy.copy_folder(identity(alias), identity(support), TWO, lambda _: None)
        self.assertFalse((support / 'kept-copies').exists())

    def test_storage_includes_unregistered_folders(self):
        support = identity(self.support)
        kept = kept_copy.copy_folder(identity(self.one), support, TWO, lambda _: None)
        unregistered = self.support / 'kept-copies' / ONE / 'files'
        unregistered.mkdir(parents=True)
        (unregistered / 'loose.txt').write_bytes(b'unregistered bytes')
        totals = kept_copy.storage_folders(support)
        self.assertEqual({entry['id'] for entry in totals}, {ONE, TWO})
        self.assertEqual(next(entry['bytes'] for entry in totals if entry['id'] == ONE), len(b'unregistered bytes'))
        self.assertTrue(Path(kept['path']).is_dir())

    def test_startup_sweeps_only_unregistered_marked_envelopes(self):
        source, support = identity(self.one), identity(self.support)
        orphan = kept_copy.copy_folder(source, support, TWO, lambda _: None)
        registered = kept_copy.copy_folder(source, support, ONE, lambda _: None)
        orphan_envelope = Path(orphan['path']).parent
        (Path(orphan['path']) / 'outside').symlink_to(self.one, target_is_directory=True)
        loose_id = 'a' * 32
        loose = self.support / 'kept-copies' / loose_id
        loose.mkdir()
        write(loose, 'files/user.txt', b'user files stay')
        # A marker copied into another envelope cannot authorise deleting it.
        forged_id = 'b' * 32
        forged = self.support / 'kept-copies' / forged_id
        forged.mkdir()
        write(forged, 'files/user.txt', b'copied marker is insufficient')
        marker = '.multiwell-kept-copy'
        if (orphan_envelope / marker).exists():
            (forged / marker).write_bytes((orphan_envelope / marker).read_bytes())
        self.assertEqual(kept_copy.sweep_unregistered(support, {ONE}), [TWO])
        self.assertFalse(orphan_envelope.exists())
        self.assertTrue(Path(registered['path']).is_dir())
        self.assertEqual((loose / 'files/user.txt').read_bytes(), b'user files stay')
        self.assertEqual((forged / 'files/user.txt').read_bytes(), b'copied marker is insufficient')
        inventory = {entry['id']: entry for entry in kept_copy.storage_folders(support)}
        self.assertFalse(inventory[loose_id]['marked'])
        self.assertFalse(inventory[forged_id]['marked'])
        self.assertEqual(digests(self.one), self.before)

    def test_startup_retries_removal_after_the_registration_was_forgotten(self):
        support = identity(self.support)
        kept = kept_copy.copy_folder(identity(self.one), support, TWO, lambda _: None)
        envelope = Path(kept['path']).parent
        (envelope / '.multiwell-kept-copy').unlink()  # shape of a legacy kept copy
        write(envelope, 'files/added.txt', b'user-added file inside the kept folder')
        kept_copy.remove_copy(support, TWO, kept, check_only=True)
        real_unlink = kept_copy.os.unlink

        def interrupt(name, **options):
            if name == 'added.txt':
                raise OSError('synthetic cleanup failure')
            return real_unlink(name, **options)

        with mock.patch.object(kept_copy.os, 'unlink', side_effect=interrupt):
            with self.assertRaisesRegex(OSError, 'synthetic cleanup failure'):
                kept_copy.remove_copy(support, TWO, kept)
        self.assertTrue(kept_copy.storage_folders(support)[0]['marked'])
        self.assertEqual(kept_copy.sweep_unregistered(support, set()), [TWO])
        self.assertFalse(envelope.exists())
        self.assertEqual(digests(self.one), self.before)

    def test_retry_reconciles_the_receipt_after_one_file_was_installed(self):
        source, support = identity(self.one), identity(self.support)
        kept = kept_copy.copy_folder(source, support, TWO, lambda _: None)
        copied = Path(kept['path'])
        write(self.one, 'note.txt', b'new note')
        write(self.one, 'voice.wav', b'new voice')
        real_replace = kept_copy.os.replace

        def interrupt(src, dst, **options):
            if src == dst == 'voice.wav':
                raise OSError('synthetic interruption')
            return real_replace(src, dst, **options)

        with mock.patch.object(kept_copy.os, 'replace', side_effect=interrupt):
            with self.assertRaisesRegex(OSError, 'synthetic interruption'):
                kept_copy.update_copy(source, support, TWO, kept, lambda _: None)
        self.assertEqual((copied / 'note.txt').read_bytes(), b'new note')
        self.assertEqual(kept_copy.update_plan(source, support, TWO, kept)['total'], 1)
        self.assertEqual(kept_copy.update_copy(source, support, TWO, kept, lambda _: None), [])
        receipt = json.loads((copied.parent / '.receipt.json').read_text())
        for name in ('note.txt', 'voice.wav'):
            self.assertEqual(receipt[name]['sha256'], hashlib.sha256((copied / name).read_bytes()).hexdigest())
        self.assertEqual(list(copied.glob('*edited copy*')), [])

    def test_retry_reuses_the_edit_already_preserved_before_interruption(self):
        source, support = identity(self.one), identity(self.support)
        kept = kept_copy.copy_folder(source, support, TWO, lambda _: None)
        copied = Path(kept['path'])
        write(copied, 'note.txt', b'kept edit')
        real_replace = kept_copy.os.replace

        def interrupt(src, dst, **options):
            if src == dst == 'note.txt':
                raise OSError('synthetic interruption')
            return real_replace(src, dst, **options)

        with mock.patch.object(kept_copy.os, 'replace', side_effect=interrupt):
            with self.assertRaisesRegex(OSError, 'synthetic interruption'):
                kept_copy.update_copy(source, support, TWO, kept, lambda _: None)
        self.assertEqual(kept_copy.update_plan(source, support, TWO, kept)['total'], 1)
        aside = 'note (edited copy).txt'
        self.assertEqual(kept_copy.update_copy(source, support, TWO, kept, lambda _: None), [aside])
        self.assertEqual((copied / aside).read_bytes(), b'kept edit')
        self.assertEqual(sorted(path.name for path in copied.glob('*edited copy*')), [aside])
        self.assertEqual(digests(self.one), self.before)


if __name__ == '__main__':
    unittest.main()
