"""Legacy transcript import through the real engine dispatcher, using invented recordings."""
from dataclasses import replace
import hashlib
import json
import wave
from unittest import mock

from rag_worker import timed_transcript, vault_record
from tests import test_task_runner as fixture


def recording(root, relative_path, sample=0):
    path = root / relative_path
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), 'wb') as audio:
        audio.setparams((1, 2, 8000, 0, 'NONE', 'not compressed'))
        audio.writeframes(sample.to_bytes(2, 'little') * 16000)
    return path


def legacy(path, **changes):
    return {
        'source_sha256': hashlib.sha256(path.read_bytes()).hexdigest(),
        'engine': 'Invented legacy transcriber',
        'cues': [{'start': 0.125, 'end': 1.25, 'text': 'The green boat.'}],
    } | changes


def row(relative_path, payload):
    return {'relativePath': relative_path, 'json': payload if isinstance(payload, str) else json.dumps(payload)}


class TranscriptVault(fixture.Base):
    def place(self):
        return replace(super().place(), members=(fixture.ONE, fixture.TWO))


class LegacyTranscriptPreview(TranscriptVault):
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
