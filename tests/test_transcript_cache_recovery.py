"""Rebuild generated transcript caches without calling a model."""
import unittest
import test_desktop_engine as engine_tests


class TranscriptCacheRecoveryTests(unittest.TestCase):
    run_engine = engine_tests.DesktopEngineTests.run_engine

    def test_damaged_transcript_is_rebuilt_only_after_transcription_succeeds(self):
        self.run_engine("""
            import json
            from unittest.mock import patch
            from rag_worker.ingestion import transcribe

            cache = DATA / 'transcripts' / 'recording.json'
            cache.parent.mkdir()
            damaged = b'{"cues":'
            cache.write_bytes(damaged)
            recording = {'id': 'recording', 'sha256': 'generated-source', 'has_audio': True}
            path = 'rag_worker.desktop_inference.transcribe'
            with patch(path) as provider:
                try:
                    transcribe(recording, [])
                except json.JSONDecodeError:
                    pass
                else:
                    raise AssertionError('main unexpectedly read the damaged record')
                provider.assert_not_called()
            assert cache.read_bytes() == damaged
        """)
