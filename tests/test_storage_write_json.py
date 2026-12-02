"""Atomic JSON publication under a deterministic competing writer."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from rag_worker.storage import write_json


class WriteJsonTests(unittest.TestCase):
    def test_overlapping_transcript_writers_share_staging_on_main(self):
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
                with self.assertRaises(FileNotFoundError):
                    write_json(path, {'text': 'first writer'})

            self.assertEqual(values, [{'text': 'competing writer'}])
            self.assertEqual(staged[0], staged[1])
            self.assertEqual(json.loads(path.read_bytes()), {'text': 'competing writer'})
            self.assertEqual(list(path.parent.iterdir()), [path])
