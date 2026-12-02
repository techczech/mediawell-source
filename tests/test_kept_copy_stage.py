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
