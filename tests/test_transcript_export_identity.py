"""Desktop export uses only transmissible records tied to the generated source."""
import unittest
import test_desktop_engine as engine_tests


class TranscriptExportIdentityTests(unittest.TestCase):
    run_engine = engine_tests.DesktopEngineTests.run_engine

    def test_export_preserves_healthy_records_and_excludes_unusable_transcripts(self):
        self.run_engine("""
            import json
            from rag_worker.desktop_api import export

            transcripts = DATA / 'transcripts'
            transcripts.mkdir()
            good = {'source_sha256': 'good-source', 'engine': 'fixture',
                    'cues': [{'start': 0, 'end': 1, 'text': 'invented wording'}]}
            stale = {'source_sha256': 'a-different-source', 'engine': 'fixture',
                     'cues': [{'start': 0, 'end': 1, 'text': 'a different invented recording'}]}
            payloads = {'good': json.dumps(good), 'bad-shape': '[1]', 'stale': json.dumps(stale)}
            with database() as db:
                for key, raw in payloads.items():
                    (transcripts / (key + '.json')).write_text(raw)
                    db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,has_audio,source_name) VALUES(?,?,?,?,1,0,1,?)",
                               (key, key, str(DATA / (key + '.wav')), key + '-source', key + '.wav'))

            try:
                export()
            except TypeError as error:
                assert 'list indices must be integers' in str(error), error
            else:
                raise AssertionError('main no longer crashes reading the array body')
            assert {key: (transcripts / (key + '.json')).read_text() for key in payloads} == payloads
        """)
