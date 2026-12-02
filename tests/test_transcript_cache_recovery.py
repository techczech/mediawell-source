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
            def fail(_):
                assert cache.read_bytes() == damaged
                raise OSError('injected transcription failure')
            with patch(path, side_effect=fail):
                try:
                    transcribe(recording, [])
                except OSError as error:
                    assert str(error) == 'injected transcription failure'
                else:
                    raise AssertionError('failed transcription was treated as complete')
            assert cache.read_bytes() == damaged
            cues = [{'start': 0, 'end': 1, 'text': 'invented words'}]
            with patch(path, return_value=cues) as provider:
                result = transcribe(recording, [])
                provider.assert_called_once_with(recording)
            assert result['cues'] == cues
            assert json.loads(cache.read_bytes()) == result
        """)

    def test_readiness_does_not_treat_an_unusable_cache_as_ready(self):
        self.run_engine("""
            import json
            from unittest.mock import patch
            from rag_worker.desktop_jobs import required_processing_roles
            from rag_worker.ingestion import transcribe

            cache = DATA / 'transcripts' / 'recording.json'
            cache.parent.mkdir()
            recording = {'id': 'recording', 'sha256': 'generated-source', 'has_audio': True}
            with database() as db:
                db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,has_audio,source_name) VALUES(?,?,?,?,1,0,1,?)",
                           ('recording', 'Invented audio', str(DATA / 'invented.wav'), 'generated-source', 'invented.wav'))
                cache.write_text(json.dumps({'source_sha256': 'generated-source', 'engine': 'fixture', 'cues': None}))
                assert required_processing_roles(db) == ['embedding', 'transcription']
                valid = {'source_sha256': 'generated-source', 'engine': 'fixture', 'cues': []}
                cache.write_text(json.dumps(valid))
                assert required_processing_roles(db) == ['embedding']
            with patch('rag_worker.desktop_inference.transcribe', side_effect=AssertionError('unexpected provider call')):
                assert transcribe(recording, []) == valid
        """)
