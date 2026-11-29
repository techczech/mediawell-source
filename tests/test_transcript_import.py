"""Legacy transcript import through the real engine dispatcher, using invented recordings."""
from dataclasses import replace
import hashlib
import json
import wave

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
