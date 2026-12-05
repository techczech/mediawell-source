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

    def test_each_consumed_cue_must_be_readable_before_reusing_the_cache(self):
        self.run_engine("""
            import json
            from unittest.mock import patch
            from rag_worker.desktop_api import export
            from rag_worker.desktop_jobs import required_processing_roles
            from rag_worker.ingestion import chunk_cues, transcribe

            cache = DATA / 'transcripts' / 'recording.json'
            cache.parent.mkdir()
            item = {'id': 'recording', 'sha256': 'generated-source', 'has_audio': True}
            with database() as db:
                db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,has_audio,source_name) VALUES(?,?,?,?,4,0,1,?)",
                           ('recording', 'Invented audio', str(DATA / 'invented.wav'), 'generated-source', 'invented.wav'))

            generated = [{'start': 0, 'end': 1, 'text': 'readable fixture words'}]
            malformed = [
                None,
                {'start': 0, 'text': 'missing endpoint'},
                {'start': [], 'end': 1, 'text': 'wrong time'},
                {'start': 'not a time', 'end': 1, 'text': 'wrong time'},
                {'start': 0, 'end': 1, 'text': {'invalid': True}},
                {'start': float('nan'), 'end': 1, 'text': 'JSON NaN'},
                {'start': 0, 'end': float('inf'), 'text': 'JSON Infinity'},
                {'start': 'nan', 'end': 1, 'text': 'string nan'},
                {'start': 0, 'end': '1e999', 'text': 'string 1e999'},
            ]
            ignored = []
            for cue in malformed:
                raw = json.dumps({'source_sha256': 'generated-source', 'engine': 'fixture', 'cues': [cue]})
                raw = raw.encode()
                cache.write_bytes(raw)
                with database() as db:
                    if required_processing_roles(db) != ['embedding', 'transcription']:
                        ignored.append(('readiness', cue))
                exported = export()
                if exported['transcripts']:
                    ignored.append(('export', cue))
                else:
                    json.dumps(exported, allow_nan=False)
                def generated_provider(_):
                    assert cache.read_bytes() == raw
                    return generated
                with patch('rag_worker.desktop_inference.transcribe', side_effect=generated_provider) as provider:
                    transcript = transcribe(item, [])
                if not provider.called or transcript['cues'] != generated:
                    ignored.append(('transcription', cue))
                else:
                    assert chunk_cues(transcript['cues'], 4)[0]['text'] == generated[0]['text']
            assert not ignored, ignored

            rejected = json.dumps({'source_sha256': 'generated-source', 'engine': 'fixture',
                                   'cues': [{'start': 0, 'text': 'missing endpoint'}]}).encode()
            cache.write_bytes(rejected)
            with patch('rag_worker.desktop_inference.transcribe', side_effect=OSError('injected failure')) as provider:
                try:
                    transcribe(item, [])
                except OSError as error:
                    assert str(error) == 'injected failure'
                else:
                    raise AssertionError('failed transcription was treated as complete')
                provider.assert_called_once_with(item)
            assert cache.read_bytes() == rejected

            legacy = {'source_sha256': 'generated-source', 'engine': 'fixture',
                      'cues': [{'start': '0', 'end': '1', 'text': 'legacy numeric string timestamps'}]}
            cache.write_text(json.dumps(legacy))
            with patch('rag_worker.desktop_inference.transcribe', side_effect=AssertionError('legacy cache unexpectedly rebuilt')):
                assert transcribe(item, []) == legacy
        """)
