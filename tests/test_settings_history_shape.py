"""Saved engine audit data is checked before it can be overwritten."""
import unittest

import test_desktop_engine as engine_tests


class SettingsHistoryTests(unittest.TestCase):
    run_engine = engine_tests.DesktopEngineTests.run_engine

    def test_bad_history_refuses_settings_save_without_touching_either_file(self):
        self.run_engine("""
            from rag_worker.desktop_config import DesktopError, config, save_settings

            path = DATA / 'desktop-settings-history.json'
            settings = DATA / 'private-desktop-config.json'
            save_settings(config())
            old, prior = settings.read_bytes(), path.read_bytes()
            failures = []
            for malformed in [b'{', b'{}', b'[null]', b'[{"time": []}]']:
                settings.write_bytes(old)
                path.write_bytes(malformed)
                try:
                    save_settings(config() | {'remote_url': 'http://127.0.0.1:18888'})
                except DesktopError:
                    pass
                except Exception as error:
                    failures.append(type(error).__name__)
                else:
                    failures.append('accepted malformed history')
                if settings.read_bytes() != old or path.read_bytes() != malformed:
                    failures.append('changed saved bytes')
            assert not failures, failures
            path.write_bytes(prior)
            candidate = config() | {'remote_url': 'http://127.0.0.1:18888'}
            save_settings(candidate)
            assert config()['remote_url'] == candidate['remote_url']
        """)

    def test_state_preserves_and_reports_readable_audit_rows(self):
        self.run_engine("""
            from unittest.mock import patch
            from rag_worker import desktop_api as api

            path = DATA / 'desktop-settings-history.json'
            prior = b'[{"time":2,"action":"current"},null,{"time":"bad"},{"action":"older"}]'
            path.write_bytes(prior)
            with patch.object(api, 'model_state', side_effect=lambda key: {'id': key, 'status': 'absent'}):
                history = api.state()['history']
                assert history == [{'action': 'older'}, {'time': 2, 'action': 'current'}], history
                assert path.read_bytes() == prior
                path.write_bytes(b'null')
                assert api.state()['history'] == []
                assert path.read_bytes() == b'null'
        """)

    def test_model_add_and_remove_leave_saved_records_when_history_is_unreadable(self):
        self.run_engine("""
            from rag_worker.desktop_config import DesktopError
            from rag_worker import recognition_models as models

            history = DATA / 'desktop-settings-history.json'
            first = {'id': 'ocr-' + '1' * 32, 'repo': 'fixture/first', 'revision': '1' * 40}
            candidate = {'id': 'ocr-' + '2' * 32, 'repo': 'fixture/second', 'revision': '2' * 40}
            models.register(first)
            saved = models._ledger().read_bytes()
            cache = models._cache(first['id'])
            cache.mkdir(parents=True)
            sample = cache / 'generated-partial'
            sample.write_bytes(b'generated incomplete model bytes')
            malformed = b'{"legacy":"unreadable history shape"}'
            problems = []
            for operation in (lambda: models.register(candidate), lambda: models.remove(first['id'])):
                history.write_bytes(malformed)
                models._ledger().write_bytes(saved)
                try:
                    operation()
                except DesktopError:
                    pass
                except Exception as error:
                    problems.append(type(error).__name__)
                else:
                    problems.append('model operation accepted')
                if history.read_bytes() != malformed or models._ledger().read_bytes() != saved:
                    problems.append('changed durable records')
            assert not problems, problems
            assert sample.read_bytes() == b'generated incomplete model bytes'
        """)
