"""Kept-copy receipt publication owns only the stage it opened."""
from pathlib import Path
import json
import os
import tempfile
import unittest
from unittest.mock import patch

from rag_worker import kept_copy_files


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
