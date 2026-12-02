"""Atomic JSON publication under a deterministic competing writer."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from rag_worker.storage import write_json


class WriteJsonTests(unittest.TestCase):
    def test_overlapping_transcript_writers_publish_independently(self):
        with tempfile.TemporaryDirectory() as scratch:
            path = Path(scratch) / 'transcript.json'
            write_json(path, {'text': 'original'})
            replace = Path.replace
            staged = []
            values = []

            def interrupted_replace(source, target):
                staged.append(source)
                if len(staged) == 1:
                    self.assertEqual(json.loads(path.read_bytes()), {'text': 'original'})
                    write_json(path, {'text': 'competing writer'})
                    values.append(json.loads(path.read_bytes()))
                return replace(source, target)

            with patch.object(Path, 'replace', interrupted_replace):
                write_json(path, {'text': 'first writer'})

            self.assertEqual(values, [{'text': 'competing writer'}])
            self.assertNotEqual(staged[0], staged[1])
            self.assertEqual(json.loads(path.read_bytes()), {'text': 'first writer'})
            self.assertEqual(list(path.parent.iterdir()), [path])

    def test_refused_replacement_preserves_the_exact_previous_transcript_and_can_retry(self):
        with tempfile.TemporaryDirectory() as scratch:
            path = Path(scratch) / 'transcript.json'
            prior = '{"text": "příběh"}\n'.encode()
            path.write_bytes(prior)
            wanted = {'text': 'další čtení'}

            with patch.object(Path, 'replace', side_effect=PermissionError('injected refusal')):
                with self.assertRaisesRegex(PermissionError, 'injected refusal'):
                    write_json(path, wanted)

            self.assertEqual(path.read_bytes(), prior)
            self.assertEqual(list(path.parent.iterdir()), [path])

            write_json(path, wanted)
            self.assertEqual(json.loads(path.read_bytes()), wanted)
            self.assertIn('další čtení'.encode(), path.read_bytes())
            self.assertEqual(list(path.parent.iterdir()), [path])
