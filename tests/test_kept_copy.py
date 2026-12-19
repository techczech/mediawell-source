"""Verified kept copies, entirely under the checkout's ignored output."""
import os
from unittest.mock import patch
from rag_worker import kept_copy_files
import hashlib
import json
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest import mock
import wave

from PIL import Image

from rag_worker import browse_api, kept_copy
from rag_worker.vault_record import ItemIdentity, RecordStore
from tests.test_task_runner import Base, ONE, TWO, spec, write


def identity(path):
    found = path.stat()
    return {'path': str(path), 'device': str(found.st_dev), 'inode': str(found.st_ino)}


def digests(folder):
    return {item.relative_to(folder).as_posix(): hashlib.sha256(item.read_bytes()).hexdigest()
            for item in folder.rglob('*') if item.is_file() and not item.is_symlink()}


def mark_removal(copied, identifier):
    envelope = kept_copy.os.open(copied.parent, kept_copy.os.O_RDONLY)
    try:
        kept_copy.mark(envelope, identifier, kept_copy.REMOVAL)
    finally:
        kept_copy.os.close(envelope)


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
        from rag_worker.task_execution import run_items
        from rag_worker.task_runner import handle, vault_store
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
        from rag_worker.task_store import TaskError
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
        self.assertEqual((copied / 'note (previous copy).txt.md').read_bytes(), b'saved record')
        self.assertEqual(hashlib.sha256((copied / 'note (previous copy).txt').read_bytes()).hexdigest(), self.before['note.txt'])
        self.assertEqual({name: digests(copied)[name] for name in before}, before)
        self.assertTrue((copied / 'nested/new.txt.md').is_file())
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
        self.assertEqual((copied / (name + '.md')).read_bytes(), b'record of earlier verified bytes')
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

    def test_storage_measures_kept_items_and_allocated_bytes_without_following_links(self):
        support = identity(self.support)
        kept = kept_copy.copy_folder(identity(self.one), support, TWO, lambda _: None)
        copied = Path(kept['path'])
        write(copied, 'added.txt', b'new item')
        write(copied, 'note.txt.md', b'item record')
        write(copied, '.hidden/hidden.txt', b'hidden text')
        (copied / 'outside').symlink_to(self.two, target_is_directory=True)
        entry = kept_copy.storage_folders(support)[0]
        self.assertEqual(entry['id'], copied.parent.name)
        self.assertEqual(entry['itemCount'], len(self.before) + 1)
        expected = sum(item.stat().st_blocks * 512 for item in copied.parent.rglob('*')
                       if not item.is_symlink() and item.is_file())
        self.assertEqual(entry['diskBytes'], expected)

        with mock.patch.object(kept_copy, 'MAX_STORAGE_ENTRIES', 1):
            limited = kept_copy.storage_folders(support)[0]
        self.assertEqual((limited['id'], limited['device'], limited['inode'], limited['marked']),
                         (entry['id'], entry['device'], entry['inode'], True))
        self.assertIsNone(limited['itemCount'])
        self.assertIsNone(limited['diskBytes'])

    def test_update_rebuilds_a_missing_receipt_and_preserves_an_unverified_difference(self):
        source, support = identity(self.one), identity(self.support)
        kept = kept_copy.copy_folder(source, support, TWO, lambda _: None)
        copied = Path(kept['path'])
        path = copied.parent / '.receipt.json'
        path.unlink()
        write(copied, 'note.txt', b'person edit without a receipt')
        self.assertEqual(kept_copy.update_plan(source, support, TWO, kept)['total'], 1)
        saved = kept_copy.update_copy(source, support, TWO, kept, lambda _: None)
        self.assertEqual(saved, ['note (edited copy).txt'])
        self.assertEqual((copied / saved[0]).read_bytes(), b'person edit without a receipt')
        records = json.loads(path.read_text())
        self.assertEqual(records['note.txt']['sha256'], self.before['note.txt'])
        self.assertEqual(records['picture.png']['sha256'], self.before['picture.png'])
        self.assertEqual(digests(self.one), self.before)

    def test_update_moves_old_record_with_edit_and_writes_fresh_record(self):
        source, support = identity(self.one), identity(self.support)
        kept = kept_copy.copy_folder(source, support, TWO, lambda _: None)
        copied = Path(kept['path'])
        write(copied, 'note.txt', b'user edited the kept file')
        copied_digest = hashlib.sha256((copied / 'note.txt').read_bytes()).hexdigest()
        store = RecordStore.for_kept_reads({TWO: copied})
        self.addCleanup(store.close)
        note = store.create(ItemIdentity(copied_digest, f'{TWO}/note.txt', 'text', 25))
        note.set_notes('Notes on the edited bytes')
        store.save(note)
        write(self.one, 'note.txt', b'new source content')
        self.assertEqual(kept_copy.update_copy(source, support, TWO, kept, lambda _: None), ['note (edited copy).txt'])
        old = store.load(f'{TWO}/note (edited copy).txt')
        fresh = store.load(f'{TWO}/note.txt')
        self.assertIsNotNone(old)
        self.assertEqual((old.notes, old.meta['fingerprint']), ('Notes on the edited bytes', copied_digest))
        self.assertEqual(fresh.meta['fingerprint'], hashlib.sha256(b'new source content').hexdigest())
        self.assertEqual(fresh.notes, '')

    def test_update_finishes_a_sidecar_write_interrupted_after_install(self):
        source, support = identity(self.one), identity(self.support)
        kept = kept_copy.copy_folder(source, support, TWO, lambda _: None)
        copied = Path(kept['path'])
        write(copied, 'note.txt', b'person edit')
        write(copied, 'note.txt.md', b'old record bytes')
        write(self.one, 'note.txt', b'new source bytes')
        write_sidecar = kept_copy.write_sidecar

        def interrupt(parent, name, raw, base):
            if name == 'note.txt':
                raise OSError('synthetic interrupted record write')
            return write_sidecar(parent, name, raw, base)

        with mock.patch.object(kept_copy, 'write_sidecar', side_effect=interrupt):
            with self.assertRaisesRegex(OSError, 'interrupted record write'):
                kept_copy.update_copy(source, support, TWO, kept, lambda _: None)
        self.assertEqual((copied / 'note.txt').read_bytes(), b'new source bytes')
        self.assertTrue(kept_copy.update_plan(source, support, TWO, kept)['needsReceiptRepair'])
        self.assertEqual(kept_copy.update_copy(source, support, TWO, kept, lambda _: None), ['note (edited copy).txt'])
        records = RecordStore.for_kept_reads({TWO: copied})
        self.addCleanup(records.close)
        self.assertEqual(records.load(f'{TWO}/note.txt').meta['fingerprint'], hashlib.sha256(b'new source bytes').hexdigest())
        self.assertEqual((copied / 'note (edited copy).txt.md').read_bytes(), b'old record bytes')

    def test_every_file_update_catches_same_size_same_time_edits(self):
        source, support = identity(self.one), identity(self.support)
        kept = kept_copy.copy_folder(source, support, TWO, lambda _: None)
        file = self.one / 'note.txt'
        meta = file.stat()
        change = b'x' * meta.st_size
        file.write_bytes(change)
        kept_copy.os.utime(file, ns=(meta.st_atime_ns, meta.st_mtime_ns))
        self.assertEqual(kept_copy.update_plan(source, support, TWO, kept)['total'], 0)
        copied = Path(kept['path'])
        kept_copy.update_copy(source, support, TWO, kept, lambda _: None, check_every_file=True)
        self.assertEqual((copied / 'note.txt').read_bytes(), change)
        self.assertEqual(file.read_bytes(), change)

    def test_storage_reports_a_confirmed_removal_blocked_by_a_hard_link(self):
        support = identity(self.support)
        kept = kept_copy.copy_folder(identity(self.one), support, TWO, lambda _: None)
        copied = Path(kept['path'])
        mark_removal(copied, TWO)
        (copied / 'linked.txt').hardlink_to(self.one / 'note.txt')
        self.assertEqual(kept_copy.sweep_unregistered(support, set())['removed'], [])
        self.assertEqual(kept_copy.storage_folders(support)[0]['cleanupBlocked'], 'shared-file')
        self.assertTrue((copied / 'linked.txt').exists())
        self.assertEqual(digests(self.one), self.before)

    def test_startup_preserves_unregistered_complete_copies_and_only_cleans_owned_staging(self):
        source, support = identity(self.one), identity(self.support)
        orphan = kept_copy.copy_folder(source, support, TWO, lambda _: None)
        registered = kept_copy.copy_folder(source, support, ONE, lambda _: None)
        orphan_envelope = Path(orphan['path']).parent
        write(Path(orphan['path']), 'added.txt', b'person-added bytes in a complete copy')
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
        (orphan_envelope / '.multiwell-remove-copy').write_bytes((orphan_envelope / marker).read_bytes())
        if (orphan_envelope / marker).exists():
            (forged / marker).write_bytes((orphan_envelope / marker).read_bytes())
        stage_id = 'c' * 32
        stage = self.support / 'kept-copies' / ('.pending-' + stage_id)
        stage.mkdir(mode=0o700)
        stage_fd = kept_copy.os.open(stage, kept_copy.os.O_RDONLY)
        try:
            kept_copy.mark(stage_fd, stage_id)
        finally:
            kept_copy.os.close(stage_fd)
        self.assertEqual(kept_copy.sweep_unregistered(support, {ONE})['removed'], [stage.name])
        self.assertEqual((Path(orphan['path']) / 'added.txt').read_bytes(), b'person-added bytes in a complete copy')
        self.assertFalse(stage.exists())
        self.assertTrue(Path(registered['path']).is_dir())
        self.assertEqual((loose / 'files/user.txt').read_bytes(), b'user files stay')
        self.assertEqual((forged / 'files/user.txt').read_bytes(), b'copied marker is insufficient')
        inventory = {entry['id']: entry for entry in kept_copy.storage_folders(support)}
        self.assertGreater(inventory[TWO]['bytes'], len(b'person-added bytes in a complete copy'))
        self.assertTrue(inventory[TWO]['marked'])
        self.assertFalse(inventory[loose_id]['marked'])
        self.assertFalse(inventory[forged_id]['marked'])
        self.assertEqual(digests(self.one), self.before)

    def test_remove_preflight_cannot_authorise_sweeping_after_a_failed_vault_save(self):
        support = identity(self.support)
        kept = kept_copy.copy_folder(identity(self.one), support, TWO, lambda _: None)
        copied = Path(kept['path'])
        write(copied, 'added.txt', b'person added this')
        kept_copy.remove_copy(support, TWO, kept, check_only=True)
        # The vault save failed, then an older vault store was restored.
        kept_copy.sweep_unregistered(support, set())
        self.assertEqual((copied / 'added.txt').read_bytes(), b'person added this')
        self.assertFalse((copied.parent / kept_copy.REMOVAL).exists())

    def test_startup_clears_a_removal_note_while_the_copy_is_still_registered(self):
        support = identity(self.support)
        kept = kept_copy.copy_folder(identity(self.one), support, TWO, lambda _: None)
        copied = Path(kept['path'])
        write(copied, 'added.txt', b'person added this')
        mark_removal(copied, TWO)
        self.assertEqual(kept_copy.sweep_unregistered(support, {TWO}), {'removed': [], 'cleared': [TWO]})
        self.assertFalse((copied.parent / kept_copy.REMOVAL).exists())
        kept_copy.sweep_unregistered(support, set())
        self.assertEqual((copied / 'added.txt').read_bytes(), b'person added this')

    def test_startup_leaves_replacement_files_under_an_old_removal_note(self):
        support = identity(self.support)
        kept = kept_copy.copy_folder(identity(self.one), support, TWO, lambda _: None)
        original_copy = Path(kept['path'])
        mark_removal(original_copy, TWO)
        moved = original_copy.rename(original_copy.with_name('files-moved'))
        original_copy.mkdir()
        write(original_copy, 'replacement.txt', b'person-added replacement bytes')
        self.assertEqual(kept_copy.sweep_unregistered(support, set())['removed'], [])
        self.assertEqual((original_copy / 'replacement.txt').read_bytes(), b'person-added replacement bytes')
        self.assertEqual(digests(moved), self.before)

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
        self.assertTrue((envelope / '.multiwell-remove-copy').is_file())
        self.assertEqual(kept_copy.sweep_unregistered(support, set())['removed'], [TWO])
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

    def close_engine_part_way(self, start, step, at):
        """Close the engine's browse side while its copy is inside call number `at` of `step`."""
        jobs, reached, calls = kept_copy.CopyJobs(), threading.Event(), []
        real = getattr(kept_copy, step)

        def held(*args, **options):
            calls.append(args)
            if len(calls) == at:
                reached.set()
                # Where a quit finds it: the step finishes, but only after close has asked the copy to stop.
                jobs.cancelled.wait(5)
            return real(*args, **options)

        with mock.patch.object(kept_copy, step, side_effect=held), mock.patch.object(kept_copy, 'jobs', jobs):
            start(jobs)
            self.assertTrue(reached.wait(10))
            browse_api.close()
        # Read at once: after this the engine's process ends and takes the thread with it.
        left = [path.name for path in (self.support / 'kept-copies').glob('.pending-*')]
        self.assertEqual(left, [], 'the closed engine left a stage behind')
        self.assertEqual([thread for thread in threading.enumerate() if thread.name == 'multiwell-kept-copy'], [])
        self.assertEqual(len(calls), at)
        with self.assertRaisesRegex(kept_copy.CopyError, 'closing'):
            start(jobs)
        self.assertEqual(digests(self.one), self.source_now)

    def finish(self, start):
        """The next engine is a new process, so it has a new job holder."""
        jobs = kept_copy.CopyJobs()
        start(jobs)
        jobs.thread.join(30)
        self.assertEqual(jobs.status(ONE)['state'], 'complete', jobs.status(ONE))

    def test_closing_the_engine_stops_a_new_copy_and_clears_its_stage(self):
        source, support, self.source_now = identity(self.one), identity(self.support), digests(self.one)
        start = lambda jobs: jobs.start(source, support, ONE)
        self.close_engine_part_way(start, 'copy_one', 2)
        self.assertEqual(list((self.support / 'kept-copies').iterdir()), [])
        self.finish(start)
        self.assertEqual(digests(self.support / 'kept-copies' / ONE / 'files'), self.source_now)

    def test_closing_the_engine_stops_an_update_between_files_and_keeps_the_copy_whole(self):
        source, support = identity(self.one), identity(self.support)
        kept = kept_copy.copy_folder(source, support, TWO, lambda _: None)
        copied = Path(kept['path'])
        for name in self.before:
            write(copied, name, f'kept edit of {name}')
            write(self.one, name, f'new {name}')
        self.source_now = digests(self.one)
        edited = digests(copied)
        start = lambda jobs: jobs.start(source, support, ONE, kept=(TWO, kept))
        self.close_engine_part_way(start, 'copy_one', 2)  # nothing installed yet
        self.assertEqual(digests(copied), edited)

        self.close_engine_part_way(start, 'install_item', 2)  # two files in, the rest untouched
        now = digests(copied)
        installed = [name for name in self.before if now[name] == self.source_now[name]]
        self.assertEqual(len(installed), 2)
        self.assertEqual({name: now[name] for name in self.before if name not in installed},
                         {name: edited[name] for name in self.before if name not in installed})
        self.assertTrue(all((copied / (name + '.md')).is_file() for name in installed))
        kept_copy.remove_copy(support, TWO, kept, check_only=True)  # no file is left linked to its saved edit

        self.finish(start)
        self.assertEqual({name: digests(copied)[name] for name in self.before}, self.source_now)
        self.assertEqual({path.read_text() for path in copied.rglob('*(edited copy)*') if path.suffix != '.md'},
                         {f'kept edit of {name}' for name in self.before})

    def test_close_gives_up_on_a_copy_that_will_not_stop(self):
        release, entered = threading.Event(), threading.Event()
        self.addCleanup(release.set)

        def stuck(*_args, **_options):
            entered.set()
            release.wait(30)
            raise kept_copy.CopyError('Interrupted')

        jobs = kept_copy.CopyJobs()
        with mock.patch.object(kept_copy, 'copy_one', side_effect=stuck):
            jobs.start(identity(self.one), identity(self.support), ONE)
            self.assertTrue(entered.wait(10))
            began = time.monotonic()
            jobs.close(timeout=.1)
            self.assertLess(time.monotonic() - began, 5)
            self.assertTrue(jobs.thread.is_alive())
            release.set()
            jobs.thread.join(30)
        self.assertEqual(list((self.support / 'kept-copies').iterdir()), [])


class KeptCopyStageTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory(prefix='kept-receipt-stage-')
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.fd = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY)
        self.addCleanup(os.close, self.fd)
        self.receipt = self.root / '.receipt.json'
        self.earlier = b'{"generated": "earlier receipt"}\n'
        self.receipt.write_bytes(self.earlier)

    def test_stage_create_refusal_preserves_existing_stage_and_saved_receipt(self):
        nonce = 'a' * 32
        existing = self.root / ('.save-' + nonce)
        contents = b'invented earlier staged record'
        existing.write_bytes(contents)
        with patch.object(kept_copy_files, 'token_hex', return_value=nonce):
            with self.assertRaises(FileExistsError):
                kept_copy_files.replace_json(self.fd, self.receipt.name, {'new': 1})
        self.assertEqual(self.receipt.read_bytes(), self.earlier)
        self.assertTrue(existing.is_file(), 'the refused writer never owned the existing stage')
        self.assertEqual(existing.read_bytes(), contents)

        kept_copy_files.replace_json(self.fd, self.receipt.name, {'new': 1})
        self.assertEqual(json.loads(self.receipt.read_bytes()), {'new': 1})
        self.assertEqual(existing.read_bytes(), contents)

    def test_failed_stage_flush_keeps_previous_receipt_and_clears_only_owned_stage(self):
        from errno import ENOSPC

        existing = self.root / ('.save-' + 'b' * 32)
        contents = b'invented earlier staged record'
        existing.write_bytes(contents)
        failure = OSError(ENOSPC, 'fixture refuses receipt stage fsync')
        with patch.object(kept_copy_files, '_fsync', side_effect=failure):
            with self.assertRaisesRegex(OSError, 'fixture refuses'):
                kept_copy_files.replace_json(self.fd, self.receipt.name, {'new': True})
        self.assertEqual(self.receipt.read_bytes(), self.earlier)
        self.assertEqual(existing.read_bytes(), contents)
        self.assertEqual({path.name for path in self.root.iterdir()}, {existing.name, self.receipt.name})

        kept_copy_files.replace_json(self.fd, self.receipt.name, {'new': True})
        self.assertEqual(json.loads(self.receipt.read_bytes()), {'new': True})
        self.assertEqual(os.stat(self.receipt).st_mode & 0o777, 0o600)


if __name__ == '__main__':
    unittest.main()
