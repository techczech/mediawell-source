"""Saved engine audit data is checked before it can be overwritten."""
import unittest

import test_desktop_engine as engine_tests


class SettingsHistoryTests(unittest.TestCase):
    run_engine = engine_tests.DesktopEngineTests.run_engine

    def test_settings_actions_name_the_unreadable_history_and_recovery(self):
        self.run_engine("""
            from unittest.mock import patch
            from fastapi import HTTPException
            from rag_worker import desktop_api as api, recognition_models as models

            saved = {'id': 'ocr-' + '1' * 32, 'repo': 'fixture/saved', 'revision': '1' * 40}
            candidate = {'id': 'ocr-' + '2' * 32, 'repo': 'fixture/new', 'revision': '2' * 40}
            models.register(saved)
            (DATA / 'desktop-settings-history.json').write_bytes(b'{')
            actions = {
                'inference save': lambda: api.settings(api.SettingsRequest(inference_mode='local')),
                'Read text add': lambda: api.recognition_model_download(
                    api.PinnedRecognitionModelRequest(repo=candidate['repo'], revision=candidate['revision'])),
                'Read text remove': lambda: api.recognition_model_remove(
                    api.SavedRecognitionModelRequest(id=saved['id'])),
            }
            expected = ('MultiWell could not read the settings history (desktop-settings-history.json). '
                        'Restore this file from a backup, then try again.')
            failures = []
            with (patch.object(models, 'inspect', return_value=candidate),
                  patch.object(api.manager, 'busy', return_value=False),
                  patch.object(api.manager, 'start') as start):
                for name, action in actions.items():
                    try:
                        action()
                    except HTTPException as error:
                        if (error.status_code, error.detail) != (409, expected):
                            failures.append((name, error.status_code, error.detail))
                    else:
                        failures.append((name, 'accepted unreadable history'))
                start.assert_not_called()
            assert not failures, failures
        """)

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

    def test_unmanaged_remote_save_checks_history_before_probing_and_writes_after_probe(self):
        self.run_engine("""
            from unittest.mock import patch
            from fastapi import HTTPException
            from rag_worker import desktop_api as api, desktop_inference as inference
            from rag_worker.desktop_config import config, save_settings, SETTINGS_HISTORY

            path = DATA / SETTINGS_HISTORY
            settings = DATA / 'private-desktop-config.json'
            save_settings(config())
            prior, old = path.read_bytes(), settings.read_bytes()
            request = api.SettingsRequest(inference_mode='remote', remote_url='http://127.0.0.1:18888',
                                          remote_token='generated-test-token', remote_consent=True)

            with patch.object(api.manager, 'busy', return_value=False):
                path.write_bytes(b'{')
                with patch.object(inference, 'test_connection', return_value={'ok': True}) as probe:
                    try:
                        api.settings(request)
                    except HTTPException as error:
                        assert error.status_code == 409
                        assert SETTINGS_HISTORY in error.detail
                    else:
                        raise AssertionError('accepted unreadable history')
                    assert probe.call_count == 0, 'contacted the worker before refusing unreadable history'
                    assert path.read_bytes() == b'{'
                    assert settings.read_bytes() == old

                path.write_bytes(prior)

                def verify(_candidate):
                    assert path.read_bytes() == prior, 'published audit row before testing the worker'
                    assert settings.read_bytes() == old, 'published settings before testing the worker'
                    return result

                with patch.object(inference, 'test_connection', side_effect=verify) as probe:
                    result = {'ok': False, 'detail': 'Synthetic worker refusal.'}
                    try:
                        api.settings(request)
                    except HTTPException as error:
                        assert (error.status_code, error.detail) == (409, result['detail']), error.detail
                    else:
                        raise AssertionError('accepted a refused worker')
                    assert path.read_bytes() == prior
                    assert settings.read_bytes() == old

                    result = {'ok': True}
                    assert api.settings(request)['inference_mode'] == 'remote'
                    assert probe.call_count == 2
                    assert path.read_bytes() != prior
                    assert settings.read_bytes() != old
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

    def test_model_add_rolls_back_failed_audit_write_and_retries_once(self):
        self.run_engine("""
            import json
            import os
            from unittest.mock import patch
            from fastapi import HTTPException
            from rag_worker import desktop_api as api, recognition_models as models

            saved = {'id': 'ocr-' + '1' * 32, 'repo': 'fixture/saved', 'revision': '1' * 40}
            candidate = {'id': 'ocr-' + '2' * 32, 'repo': 'fixture/new', 'revision': '2' * 40}
            ledger = models._ledger()
            history = DATA / models.SETTINGS_HISTORY
            models.register(saved)
            old_ledger, old_history = ledger.read_bytes(), history.read_bytes()
            request = api.PinnedRecognitionModelRequest(repo=candidate['repo'], revision=candidate['revision'])
            replace = os.replace
            ledger_writes_seen = []

            def fail_history_publish(stage, target):
                if target == history:
                    ledger_writes_seen.append(candidate['id'] in models.catalogue())
                    raise OSError('generated settings history write failure')
                return replace(stage, target)

            def audit_rows():
                return [(entry['action'], entry['repo'], entry['revision'])
                        for entry in json.loads(history.read_bytes())]

            added = ('recognition-model-added', candidate['repo'], candidate['revision'])
            removed = ('recognition-model-removed', candidate['repo'], candidate['revision'])
            original = ('recognition-model-added', saved['repo'], saved['revision'])
            with (patch.object(models, 'inspect', return_value=candidate),
                  patch.object(api.manager, 'busy', return_value=False),
                  patch.object(api.manager, 'start') as start,
                  patch.object(api, 'recognition_models_list', return_value={})):
                with patch.object(os, 'replace', side_effect=fail_history_publish):
                    try:
                        api.recognition_model_download(request)
                    except HTTPException as error:
                        assert error.status_code == 503, error.detail
                    else:
                        raise AssertionError('accepted the add without an audit row')
                start.assert_not_called()
                assert ledger_writes_seen == [True], 'fixture did not fail after the ledger write'
                assert history.read_bytes() == old_history
                assert ledger.read_bytes() == old_ledger, 'failed audit write left the new model registered'

                api.recognition_model_download(request)
                start.assert_called_once_with('download', candidate['id'])
                assert models.catalogue()[candidate['id']] == candidate
                assert audit_rows() == [original, added], 'retry failed to append one add audit row'

                api.recognition_model_download(request)
                assert audit_rows() == [original, added], 'repeat add appended another audit row'

                api.recognition_model_remove(api.SavedRecognitionModelRequest(id=candidate['id']))
                assert models.catalogue() == {saved['id']: saved}
                assert audit_rows() == [original, added, removed], 'remove failed to append one audit row'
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
