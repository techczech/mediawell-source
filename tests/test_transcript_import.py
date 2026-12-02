"""Legacy transcript import through the real engine dispatcher, using invented recordings."""
from dataclasses import replace
import hashlib
import json
import os
import struct
import wave
from unittest import mock

from rag_worker import timed_transcript, transcript_import, vault_record
from tests import test_task_runner as fixture


def recording(root, relative_path, sample=0):
    path = root / relative_path
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), 'wb') as audio:
        audio.setparams((1, 2, 8000, 0, 'NONE', 'not compressed'))
        audio.writeframes(sample.to_bytes(2, 'little') * 16000)
    return path


def legacy(path, **changes):
    with path.open('rb') as audio:
        fingerprint = hashlib.file_digest(audio, 'sha256').hexdigest()
    return {
        'source_sha256': fingerprint,
        'engine': 'Invented legacy transcriber',
        'cues': [{'start': 0.125, 'end': 1.25, 'text': 'The green boat.'}],
    } | changes


def large_recording(root):
    path = root / 'long.wav'
    data_size = 512 * 1024 * 1024 + 2
    # A sparse but valid PCM WAV. Its last sample distinguishes the full hash
    # from a prefix hash and avoids allocating a large fixture in memory.
    with path.open('wb') as audio:
        audio.write(struct.pack('<4sI4s4sIHHIIHH4sI', b'RIFF', data_size + 36, b'WAVE',
                                b'fmt ', 16, 1, 1, 8000, 16000, 2, 16, b'data', data_size))
        audio.seek(44 + data_size - 2)
        audio.write(b'\x01\x00')
    return path


def row(relative_path, payload):
    return {'relativePath': relative_path, 'json': payload if isinstance(payload, str) else json.dumps(payload)}


class TranscriptVault(fixture.Base):
    def place(self):
        return replace(super().place(), members=(fixture.ONE, fixture.TWO))


class LegacyTranscriptPreview(TranscriptVault):
    def test_preview_hashes_a_recording_above_512_mib_in_chunks(self):
        original = large_recording(self.one)
        payload = legacy(original)
        seen = original.stat()
        pread = os.pread
        reads = []

        def track(fd, length, offset):
            data = pread(fd, length, offset)
            stat = os.fstat(fd)
            if (stat.st_dev, stat.st_ino) == (seen.st_dev, seen.st_ino):
                reads.append((length, offset, len(data)))
            return data

        with mock.patch.object(os, 'pread', side_effect=track):
            matched, = self.verb('previewTranscripts', rows=[row(original.name, payload)])['rows']
        self.assertEqual(matched['status'], 'matched')
        self.assertEqual(matched['path'], f'{fixture.ONE}/{original.name}')
        self.assertEqual(matched['fingerprint'], payload['source_sha256'])
        self.assertGreater(len(reads), 1)
        self.assertLessEqual(max(length for length, _, _ in reads), 1024 * 1024)
        self.assertEqual(sum(size for _, _, size in reads), seen.st_size)
        self.assertEqual(reads[-1][1] + reads[-1][2], seen.st_size)
        self.assertEqual(self.records(), [])

    def test_preview_stops_between_chunks_on_mutation_deadline_or_revocation(self):
        for interruption in ('mutation', 'deadline', 'revocation'):
            with self.subTest(interruption=interruption):
                original = recording(self.one, f'{interruption}.wav')
                item = row(original.name, legacy(original))
                seen = original.stat()
                pread = os.pread
                reads = []
                now = 0
                revoked = False

                def interrupt(fd, length, offset):
                    nonlocal now, revoked
                    data = pread(fd, length, offset)
                    stat = os.fstat(fd)
                    if (stat.st_dev, stat.st_ino) != (seen.st_dev, seen.st_ino):
                        return data
                    reads.append(offset)
                    if len(reads) == 1:
                        if interruption == 'mutation':
                            with original.open('r+b') as audio:
                                audio.seek(-2, os.SEEK_END)
                                audio.write(b'\x02\x00')
                            os.utime(original, ns=(seen.st_atime_ns, seen.st_mtime_ns))
                        elif interruption == 'deadline':
                            now = transcript_import.PREVIEW_SECONDS + 1
                        else:
                            revoked = True
                            fixture.runner.revoke(self.manager, fixture.VAULT, self.place().epoch + 1)
                    return data

                def preview():
                    return self.verb('previewTranscripts', rows=[item])['rows'][0]

                with (mock.patch.object(os, 'pread', side_effect=interrupt),
                      mock.patch.object(transcript_import, 'HASH_CHUNK', 4096, create=True),
                      mock.patch.object(transcript_import.time, 'monotonic', side_effect=lambda: now),
                      mock.patch.dict(fixture.runner._fences)):
                    if interruption == 'revocation':
                        with self.assertRaisesRegex(fixture.TaskError, 'folders changed'):
                            preview()
                        self.assertTrue(revoked)
                    else:
                        result = preview()
                        self.assertEqual(result['status'], 'retryable' if interruption == 'deadline' else 'unreadable')
                        self.assertNotIn('approval', result)
                self.assertEqual(reads, [0])
                self.assertEqual(self.records(), [])

    def test_retry_of_the_same_batch_continues_under_the_same_budget(self):
        first = recording(self.one, 'first.wav')
        unreadable = self.one / 'unreadable.wav'
        unreadable.write_bytes(b'Not a WAV container')
        last = recording(self.one, 'last.wav', sample=8)
        rows = [row(source.name, legacy(source)) for source in (first, unreadable, last)]
        inodes = {first.stat().st_ino: 'first', last.stat().st_ino: 'last'}
        reads = []
        pread = os.pread
        now = 0

        def timed_read(fd, length, offset):
            nonlocal now
            data = pread(fd, length, offset)
            name = inodes.get(os.fstat(fd).st_ino)
            if name is not None:
                reads.append(name)
                now += 40
            return data

        with (mock.patch.object(os, 'pread', side_effect=timed_read),
              mock.patch.object(transcript_import.time, 'monotonic', side_effect=lambda: now)):
            partial = self.verb('previewTranscripts', rows=rows)['rows']
            self.assertEqual([item['status'] for item in partial], ['matched', 'unreadable', 'retryable'])
            self.assertEqual(partial[0]['fingerprint'], legacy(first)['source_sha256'])
            self.assertFalse(any('approval' in item for item in partial))
            now = 0
            finished = self.verb('previewTranscripts', rows=rows)['rows']
        self.assertEqual([item['status'] for item in finished], ['matched', 'unreadable', 'matched'])
        self.assertIn('approval', finished[0])
        self.assertIn('approval', finished[2])
        self.assertEqual(reads, ['first', 'last', 'last'])
        self.assertEqual(self.records(), [])

    def test_retry_checks_duplicate_targets_from_the_whole_batch_before_issuing_approvals(self):
        source = recording(self.one, 'duplicate.wav')
        gate = recording(self.one, 'slow.wav', sample=4)
        rows = [row(source.name, legacy(source)), row(gate.name, legacy(gate)),
                row(source.name, legacy(source, engine='Another producer'))]
        pread = os.pread
        now = 0
        slow = True
        gate_inode = gate.stat().st_ino

        def timed_read(fd, length, offset):
            nonlocal now
            data = pread(fd, length, offset)
            if slow and os.fstat(fd).st_ino == gate_inode:
                now += transcript_import.PREVIEW_SECONDS
            return data

        with (mock.patch.object(os, 'pread', side_effect=timed_read),
              mock.patch.object(transcript_import.time, 'monotonic', side_effect=lambda: now)):
            partial = self.verb('previewTranscripts', rows=rows)['rows']
            self.assertEqual([item['status'] for item in partial], ['matched', 'retryable', 'retryable'])
            self.assertFalse(any('approval' in item for item in partial))
            now, slow = 0, False
            finished = self.verb('previewTranscripts', rows=rows)['rows']
        self.assertEqual([item['status'] for item in finished], ['ambiguous', 'matched', 'ambiguous'])
        self.assertTrue(all('approval' not in finished[index] for index in (0, 2)))
        self.assertIn('approval', finished[1])
        self.assertEqual(self.records(), [])

    def test_retry_rechecks_a_completed_candidate_if_its_file_key_changed(self):
        first = recording(self.one, 'first.wav')
        last = recording(self.one, 'last.wav')
        rows = [row(source.name, legacy(source)) for source in (first, last)]
        original_stat = first.stat()
        pread = os.pread
        now = 0
        slow = True
        last_inode = last.stat().st_ino

        def timed_read(fd, length, offset):
            nonlocal now
            data = pread(fd, length, offset)
            if slow and os.fstat(fd).st_ino == last_inode:
                now += transcript_import.PREVIEW_SECONDS
            return data

        with (mock.patch.object(os, 'pread', side_effect=timed_read),
              mock.patch.object(transcript_import.time, 'monotonic', side_effect=lambda: now)):
            partial = self.verb('previewTranscripts', rows=rows)['rows']
            self.assertEqual([item['status'] for item in partial], ['matched', 'retryable'])
            replacement = recording(self.base_path, 'replacement.wav', sample=4)
            os.utime(replacement, ns=(original_stat.st_atime_ns, original_stat.st_mtime_ns))
            replacement.replace(first)
            now, slow = 0, False
            finished = self.verb('previewTranscripts', rows=rows)['rows']
        self.assertEqual([item['status'] for item in finished], ['missing', 'matched'])
        self.assertIn('approval', finished[1])
        self.assertEqual(self.records(), [])

    def test_preview_matches_path_and_bytes_and_reports_each_refusal_without_writing(self):
        original = recording(self.one, 'talks/interview.wav')
        sibling = recording(self.two, 'talks/interview.wav', sample=2)
        recording(self.two, 'other/interview.wav')  # same bytes, wrong relative path
        shared = recording(self.one, 'ambiguous.wav')
        recording(self.two, 'ambiguous.wav')
        duplicate = recording(self.one, 'duplicate.wav')
        before = self.tree()
        rows = [
            row('talks/interview.wav', legacy(original)),
            row('ambiguous.wav', legacy(shared)),
            row('absent/interview.wav', legacy(original)),
            row('talks/interview.wav', '{ broken JSON'),
            row('talks/interview.wav', legacy(original, source_sha256='a' * 64)),
            row('../talks/interview.wav', legacy(original)),
            row('duplicate.wav', legacy(duplicate)),
            row('duplicate.wav', legacy(duplicate, engine='Another producer')),
        ]
        # On a case-insensitive volume the alias opens the same bytes, but it is not the
        # stored relative path that the normal recording screen uses to find its record.
        rows.append(row('Talks/interview.wav', legacy(original)))
        preview = self.verb('previewTranscripts', rows=rows)
        self.assertEqual([item['row'] for item in preview['rows']], list(range(len(rows))))
        self.assertEqual([item['status'] for item in preview['rows']], [
            'matched', 'ambiguous', 'missing', 'malformed', 'missing', 'malformed', 'ambiguous', 'ambiguous', 'missing',
        ])
        matched = preview['rows'][0]
        self.assertEqual(matched['path'], f'{fixture.ONE}/talks/interview.wav')
        self.assertEqual(matched['fingerprint'], legacy(original)['source_sha256'])
        self.assertEqual(matched['cueCount'], 1)
        self.assertEqual(matched['engine'], 'Invented legacy transcriber')
        self.assertEqual(list(self.record.iterdir()), [])
        self.assertEqual(self.tree(), before)
        self.assertNotEqual(sibling.read_bytes(), original.read_bytes())
        self.assertEqual(self.manager.started, [])

    def test_an_away_folder_prevents_a_unique_match(self):
        path = recording(self.one, 'interview.wav')
        recording(self.two, 'interview.wav')
        place = self.place()
        away = replace(place, folders=place.folders[:1])
        result, = fixture.handle(self.manager, away, 'previewTranscripts',
                                 {'rows': [row(path.name, legacy(path))]})['rows']
        self.assertEqual(result['status'], 'unreadable')
        self.assertEqual(list(self.record.iterdir()), [])

    def test_invalid_and_oversized_cues_leave_the_record_absent(self):
        path = recording(self.one, 'interview.wav')
        cue = legacy(path)['cues'][0]
        bad_cues = [
            [], [cue | {'start': True}], [cue | {'start': float('nan')}],
            [cue | {'start': -1}], [cue | {'end': cue['start']}],
            [cue | {'end': 2.1}], [cue, cue | {'start': 0.1}],
            [cue | {'text': '  '}], [cue | {'text': 'x' * (512 * 1024)}],
            [cue | {'text': '00:00:00.000 --> 00:00:01.000'}],
        ]
        for cues in bad_cues:
            with self.subTest(cues=str(cues)[:100]):
                result, = self.verb('previewTranscripts', rows=[row(path.name, legacy(path, cues=cues))])['rows']
                self.assertEqual(result['status'], 'malformed')
        self.assertEqual(list(self.record.iterdir()), [])


class LegacyTranscriptAcceptance(TranscriptVault):
    def preview(self, *rows):
        return self.verb('previewTranscripts', rows=list(rows))['rows']

    def accept(self, item, preview, *, place=None):
        return fixture.handle(self.manager, place or self.place(), 'acceptTranscript',
                              {'row': item, 'approval': preview.get('approval')})

    def test_accept_rehashes_the_whole_large_recording_and_replay_changes_nothing(self):
        original = large_recording(self.one)
        item = row(original.name, legacy(original))
        second = recording(self.one, 'second.wav')
        second_item = row(second.name, legacy(second))
        target = original.stat()
        second_inode = second.stat().st_ino
        full_hash_bytes = 0
        pread = os.pread
        now = 0
        slow = True

        def track(fd, length, offset):
            nonlocal full_hash_bytes, now
            data = pread(fd, length, offset)
            inode = os.fstat(fd).st_ino
            if inode == target.st_ino:
                full_hash_bytes += len(data)
            elif slow and inode == second_inode:
                now += transcript_import.PREVIEW_SECONDS
            return data

        with (mock.patch.object(os, 'pread', side_effect=track),
              mock.patch.object(transcript_import.time, 'monotonic', side_effect=lambda: now)):
            partial = self.preview(item, second_item)
            self.assertEqual([result['status'] for result in partial], ['matched', 'retryable'])
            self.assertNotIn('approval', partial[0])
            now, slow, full_hash_bytes = 0, False, 0
            preview, _ = self.preview(item, second_item)
            self.assertEqual(full_hash_bytes, 0)
        with mock.patch.object(os, 'pread', side_effect=track):
            self.assertEqual(self.accept(item, preview)['status'], 'imported')
        self.assertEqual(full_hash_bytes, target.st_size)
        canonical = self.record / (preview['path'] + '.md')
        before = canonical.read_bytes(), set(canonical.parent.iterdir())
        self.assertEqual(self.accept(item, preview)['status'], 'alreadyImported')
        self.assertEqual((canonical.read_bytes(), set(canonical.parent.iterdir())), before)
        accepted = self.store().load(preview['path']).machine_entry('transcript')
        self.assertEqual(accepted['active']['input_digest'], preview['fingerprint'])
        self.assertEqual(accepted['earlier'], [])

    def test_large_accept_checks_scope_spelling_and_record_revision_under_the_existing_save(self):
        source = recording(self.one, 'talks/long.wav')
        same_bytes = recording(self.one, 'different.wav')
        item = row('talks/long.wav', legacy(source))
        path = f'{fixture.ONE}/talks/long.wav'
        store = self.store()
        original = store.create(store.identify(path))
        original.set_notes('Original note')
        store.save(original)
        canonical = self.record / (path + '.md')
        before = canonical.read_bytes()
        self.assertGreater(source.stat().st_size, 4096)

        def before_swap(effect):
            return mock.patch.object(vault_record, '_step', side_effect=lambda step: effect() if step == 'before_swap' else None)

        def lose_attempt():
            raise KeyboardInterrupt

        with mock.patch.object(transcript_import, 'FINGERPRINT_LIMIT', 4096, create=True):
            preview, = self.preview(item)
            self.assertEqual(preview['approval']['revision'], original._base)
            self.assertEqual(self.accept(row(same_bytes.name, legacy(same_bytes)), preview)['status'], 'changed')

            # A case-only directory rename can keep the same original inode
            # accessible through the old path on case-insensitive vault disks.
            middle, renamed = self.one / 'intermediate', self.one / 'Talks'

            def change_spelling():
                source.parent.rename(middle)
                middle.rename(renamed)

            with before_swap(change_spelling):
                self.assertEqual(self.accept(item, preview)['status'], 'changed')
            renamed.rename(middle)
            middle.rename(source.parent)
            self.assertEqual(canonical.read_bytes(), before)

            with mock.patch.dict(fixture.runner._fences):
                with before_swap(lambda: fixture.runner.revoke(self.manager, fixture.VAULT, self.place().epoch + 1)):
                    with self.assertRaisesRegex(fixture.TaskError, 'folders changed'):
                        self.accept(item, preview)
            self.assertEqual(canonical.read_bytes(), before)

            with before_swap(lose_attempt):
                with self.assertRaises(KeyboardInterrupt):
                    self.accept(item, preview)
            self.assertEqual(canonical.read_bytes(), before)

            other = store.load(path)
            other.set_notes('Other writer’s note')
            store.save(other)
            self.assertEqual(self.accept(item, preview)['status'], 'changed')
            self.assertIsNone(store.load(path).machine_entry('transcript'))
            self.assertEqual(store.load(path).notes, 'Other writer’s note')
            preview, = self.preview(item)
            self.assertEqual(self.accept(item, preview)['status'], 'imported')
            self.assertEqual(store.load(path).notes, 'Other writer’s note')

    def test_accept_uses_the_record_and_normal_recording_read_after_legacy_json_goes_away(self):
        source = recording(self.one, 'talks/interview.wav')
        recording(self.two, 'talks/interview.wav', sample=2)
        saved_json = self.base_path / 'invented-transcript.json'
        cues = [{'start': 0.125, 'end': 0.875, 'text': 'First line.'},
                {'start': 0.875, 'end': 1.95, 'text': 'Second line.'}]
        saved_json.write_text(json.dumps(legacy(source, cues=cues)), encoding='utf-8')
        item = row('talks/interview.wav', saved_json.read_text(encoding='utf-8'))
        path = f'{fixture.ONE}/talks/interview.wav'
        store = self.store()
        existing = store.create(store.identify(path))
        existing.set_notes('A researcher’s note')
        existing.set_tags(['my-tag'])
        existing.set_body('A note in the Markdown body.\n')
        existing.add_machine_revision('description', 'Description', model='Other model',
                                      instruction_version='other-v1', input_digest=existing.meta['fingerprint'])
        store.save(existing)
        canonical = self.record / (path + '.md')
        prior_record = canonical.read_bytes()
        originals = self.tree()
        preview, = self.preview(item)
        with self.assertRaisesRegex(fixture.TaskError, 'Preview this transcript'):
            self.accept(item, {})
        self.assertIsNone(store.load(path).machine_entry('transcript'))
        self.assertEqual(self.accept(item, preview)['status'], 'imported')
        doc = store.load(path)
        entry = doc.machine_entry('transcript')
        active = entry['active']
        self.assertEqual(active['model'], 'Invented legacy transcriber')
        self.assertEqual(active['input_digest'], legacy(source)['source_sha256'])
        self.assertEqual(active['transcript_import']['json_sha256'], hashlib.sha256(saved_json.read_bytes()).hexdigest())
        self.assertTrue(active['from_proposal'])
        self.assertTrue(active['accepted_at'])
        self.assertEqual(doc.proposals, [])
        self.assertEqual(entry['earlier'], [])
        self.assertEqual((doc.notes, doc.tags, doc.body), (existing.notes, existing.tags, existing.body))
        self.assertEqual(doc.machine_entry('description'), existing.machine_entry('description'))
        previous, = canonical.parent.glob('.mw-previous-*.md')
        self.assertEqual(previous.read_bytes(), prior_record)
        self.assertEqual(self.tree(), originals)

        before = canonical.read_bytes()
        file_names = set(canonical.parent.iterdir())
        self.assertEqual(self.accept(item, preview)['status'], 'alreadyImported')
        self.assertEqual(canonical.read_bytes(), before)
        self.assertEqual(set(canonical.parent.iterdir()), file_names)

        saved_json.rename(saved_json.with_suffix('.retired'))
        place = replace(self.place(), members=(fixture.ONE, fixture.TWO))
        with mock.patch.object(timed_transcript, 'transcribe', side_effect=AssertionError('transcriber invoked')):
            result = fixture.handle(self.manager, place, 'itemRecord', {'path': path})
            self.assertEqual(timed_transcript.cues_of(result['transcript']['text']), cues)
            replacement = recording(self.base_path, 'replacement.wav', sample=7)
            replacement.replace(source)
            result = fixture.handle(self.manager, place, 'itemRecord', {'path': path})
            self.assertIsNone(result['transcript'])
            self.assertEqual(result['original'], 'changed')
        self.assertEqual(self.manager.started, [])

    def test_changed_source_json_or_record_refuses_and_an_accepted_transcript_is_preserved(self):
        media = recording(self.one, 'first.wav')
        path = f'{fixture.ONE}/first.wav'
        item = row(media.name, legacy(media))
        preview, = self.preview(item)

        place = self.place()
        away = replace(place, folders=place.folders[:1])
        self.assertEqual(self.accept(item, preview, place=away)['status'], 'changed')
        changed_json = row(media.name, legacy(media, engine='A changed engine'))
        self.assertEqual(self.accept(changed_json, preview)['status'], 'changed')
        replacement = recording(self.base_path, 'replacement.wav')
        replacement.replace(media)  # Same bytes, different identity after approval.
        self.assertEqual(self.accept(item, preview)['status'], 'changed')
        self.assertIsNone(self.store().load(path))

        preview, = self.preview(item)
        late_replacement = recording(self.base_path, 'late-replacement.wav', sample=4)

        def replace_before_swap(step):
            if step == 'before_swap':
                late_replacement.replace(media)

        with mock.patch.object(vault_record, '_step', side_effect=replace_before_swap):
            self.assertEqual(self.accept(item, preview)['status'], 'changed')
        self.assertIsNone(self.store().load(path))

        item = row(media.name, legacy(media))
        preview, = self.preview(item)
        store = self.store()
        doc = store.create(store.identify(path))
        doc.add_machine_revision('transcript', 'Already accepted by the researcher.', model='Earlier engine',
                                 instruction_version='earlier-v1', input_digest=doc.meta['fingerprint'])
        store.save(doc)
        self.assertEqual(self.accept(item, preview)['status'], 'changed')
        self.assertEqual(self.preview(item)[0]['status'], 'existing')
        self.assertEqual(store.load(path)._base, doc._base)
        self.assertEqual(store.load(path).machine_entry('transcript'), doc.machine_entry('transcript'))

    def test_interruption_after_a_durable_write_replays_safely_and_keeps_copy_placement(self):
        first = recording(self.one, 'first.wav')
        second = recording(self.two, 'second.wav')
        first_row, second_row = [row(path.name, legacy(path)) for path in (first, second)]
        place = self.place()
        place = replace(place, folders=(place.folders[0], place.folders[1] | {'placement': 'beside'}))
        first_preview, second_preview = fixture.handle(self.manager, place, 'previewTranscripts',
                                                      {'rows': [first_row, second_row]})['rows']

        def interrupt(step):
            if step == 'dir_synced':
                raise KeyboardInterrupt

        with mock.patch.object(vault_record, '_step', side_effect=interrupt):
            with self.assertRaises(KeyboardInterrupt):
                self.accept(first_row, first_preview, place=place)
        before = (self.record / fixture.ONE / 'first.wav.md').read_bytes()
        self.assertFalse((self.two / 'second.wav.md').exists())
        self.assertEqual(self.accept(first_row, first_preview, place=place)['status'], 'alreadyImported')
        self.assertEqual(self.accept(second_row, second_preview, place=place)['status'], 'imported')
        self.assertEqual((self.record / fixture.ONE / 'first.wav.md').read_bytes(), before)
        self.assertFalse((self.one / 'first.wav.md').exists())
        self.assertTrue((self.two / 'second.wav.md').exists())  # This is a vault-owned kept copy.
        self.assertFalse((self.record / fixture.TWO / 'second.wav.md').exists())
