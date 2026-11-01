"""Accompanying-text links: two issued references, an explicit confirmation, engine lifetime.

Synthetic folders only, under the repository's owned .build/ticket03/py folder. Reader checks
instrument the checked descriptor seam against an outside sentinel's inode: unchanged
sentinel bytes prove no write, not that nothing read it.
"""
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest

from test_browse_access import ENGINE_PREAMBLE, SENTINEL, Spy, identity, png

ROOT = Path(__file__).resolve().parents[1]
SCRATCH = ROOT / '.build' / 'ticket03' / 'py'
NOTES = 'Field notes for the lighthouse photograph.\n<script>alert(1)</script> <img src="https://example.invalid/x.png">\n'


def scratch():
    SCRATCH.mkdir(parents=True, exist_ok=True, mode=0o700)
    return Path(tempfile.mkdtemp(prefix='a', dir=SCRATCH)).resolve()


class AssociationTests(unittest.TestCase):
    def setUp(self):
        from rag_worker.browse_associations import TextAssociations
        from rag_worker.browse_locations import LocationRegistry
        from rag_worker.browse_sources import BrowseSources
        self.base = scratch()
        self.addCleanup(shutil.rmtree, self.base, ignore_errors=True)
        self.outside = self.base / 'outside'
        self.outside.mkdir()
        self.sentinel = self.outside / 'secret.txt'
        self.sentinel.write_bytes(SENTINEL)
        self.sentinel_id = identity(self.sentinel)
        self.root = self.base / 'granted'
        (self.root / 'notes').mkdir(parents=True)
        png(self.root / 'lighthouse.png')
        png(self.root / 'quay.png', colour='blue')
        (self.root / 'lighthouse.txt').write_text('Same base name; never linked by proximity.\n', encoding='utf-8')
        (self.root / 'notes' / 'survey.md').write_text(NOTES, encoding='utf-8')
        (self.root / 'notes' / 'latin1.txt').write_bytes('caf\xe9'.encode('latin-1'))
        (self.root / 'notes' / 'large.txt').write_bytes(b'a' * (512 * 1024 + 1))
        (self.root / 'notes' / 'page.html').write_text('<script>alert(1)</script>')
        (self.root / 'report.pdf').write_bytes(b'%PDF-1.4\n')
        self.before = self.snapshot()
        self.registry = LocationRegistry()
        self.addCleanup(self.registry.close)
        self.sources = BrowseSources(self.registry)
        self.links = TextAssociations(self.registry, self.sources)
        self.location = self.grant(self.root)
        self.items = {item['name']: item for item in self.items_of(self.location)}

    def snapshot(self):
        return sorted((str(path.relative_to(self.base)), path.stat().st_size, path.stat().st_mtime_ns) for path in self.base.rglob('*') if path.is_file())

    def grant(self, root):
        st = os.stat(root)
        location = self.registry.grant(str(root), str(st.st_dev), str(st.st_ino))['locationId']
        deadline = time.monotonic() + 10
        while self.registry.state(location)['discovery'] != 'complete':
            self.assertLess(time.monotonic(), deadline)
            time.sleep(0.01)
        return location

    def items_of(self, location):
        return self.registry.page(location, None, 250)['items']

    @staticmethod
    def ref(item):
        return item['locationId'], item['itemId'], item['revision']

    def test_link_needs_explicit_confirmation_and_two_issued_references(self):
        from rag_worker.browse_locations import BrowseError
        picture, notes = self.ref(self.items['lighthouse.png']), self.ref(self.items['survey.md'])
        self.assertIsNone(self.links.association(picture)['association'], 'nothing is linked by name or folder')
        for confirmed in (False, None, 'yes', 1):
            with self.assertRaises(BrowseError) as caught:
                self.links.link(picture, notes, confirmed)
            self.assertEqual(caught.exception.status, 422)
        for forged in (('0' * 32, notes[1], notes[2]), (notes[0], '0' * 32, notes[2]), (notes[0], notes[1], '0' * 64), ('../x', notes[1], notes[2])):
            with self.assertRaises(BrowseError):
                self.links.link(picture, forged, True)
        self.assertIsNone(self.links.association(picture)['association'])
        link = self.links.link(picture, notes, True)
        self.assertEqual(link['origin'], 'associated-source-text')
        self.assertEqual((link['confirmedBy'], link['remembered'], link['availability']), ('person', False, 'available'))
        self.assertEqual(link['text']['name'], 'survey.md')
        self.assertEqual(link['text']['folder'], 'notes')
        self.assertNotIn(str(self.base), repr(link), 'no filesystem path is disclosed')
        body = self.links.text(picture)
        self.assertEqual(body['mime'], 'text/plain')
        self.assertEqual(body['text'], NOTES, 'markup is returned verbatim as plain text, never interpreted')
        self.assertIsNone(self.links.association(self.ref(self.items['quay.png']))['association'], 'one link does not spread to neighbours')
        self.assertEqual(self.snapshot(), self.before, 'linking and reading changed no file')

    def _read_race(self, change):
        from rag_worker.browse_locations import BrowseError
        from unittest.mock import patch
        picture, notes = self.ref(self.items['lighthouse.png']), self.ref(self.items['survey.md'])
        if change == 'revoke':
            other = self.base / 'independent-text'
            other.mkdir()
            (other / 'notes.txt').write_text(NOTES, encoding='utf-8')
            notes = self.ref(self.items_of(self.grant(other))[0])
        self.links.link(picture, notes, True)
        original = self.sources.text
        def reading(*args):
            body = original(*args)
            if change == 'replace':
                (self.root / 'lighthouse.png').write_bytes(b'replacement')
            elif change == 'revoke':
                self.registry.revoke(self.location)
                self.links.forget(self.location)
            elif change == 'unlink':
                self.links.unlink(picture)
            else:
                # Avoid re-entering the patched text method while confirming the replacement.
                with patch.object(self.sources, 'text', original):
                    self.links.link(picture, self.ref(self.items['lighthouse.txt']), True)
            return body
        with patch.object(self.sources, 'text', side_effect=reading):
            with self.assertRaises(BrowseError):
                self.links.text(picture)

    def test_target_replacement_during_text_read(self):
        self._read_race('replace')

    def test_target_revocation_during_cross_folder_text_read(self):
        self._read_race('revoke')

    def test_unlink_during_text_read(self):
        self._read_race('unlink')

    def test_relink_during_text_read(self):
        self._read_race('relink')

    def _confirmation_race(self, change):
        from rag_worker.browse_locations import BrowseError
        from unittest.mock import patch
        picture = self.ref(self.items['lighthouse.png'])
        other = self.base / 'confirmation-text'
        other.mkdir()
        (other / 'notes.txt').write_text(NOTES, encoding='utf-8')
        notes = self.ref(self.items_of(self.grant(other))[0])
        original = self.sources.text
        def reading(*args):
            body = original(*args)
            if change == 'replace':
                (self.root / 'lighthouse.png').write_bytes(b'replaced during confirmation')
            else:
                self.registry.revoke(self.location)
                self.links.forget(self.location)
            return body
        with patch.object(self.sources, 'text', side_effect=reading):
            with self.assertRaises(BrowseError):
                self.links.link(picture, notes, True)
        self.assertNotIn(picture[:2], self.links._links)

    def test_target_replacement_during_confirmation_refuses_insert(self):
        self._confirmation_race('replace')

    def test_target_revocation_during_confirmation_refuses_insert(self):
        self._confirmation_race('revoke')

    def test_kinds_and_self_links_are_refused(self):
        from rag_worker.browse_locations import BrowseError
        picture, notes = self.ref(self.items['lighthouse.png']), self.ref(self.items['survey.md'])
        cases = [
            (notes, self.ref(self.items['lighthouse.txt']), 415),     # text target
            (picture, self.ref(self.items['quay.png']), 415),         # picture as text
            (picture, self.ref(self.items['page.html']), 415),        # HTML is never text here
        ]
        for target, text, status in cases:
            with self.assertRaises(BrowseError) as caught:
                self.links.link(target, text, True)
            self.assertEqual(caught.exception.status, status)
        document = self.links.link(self.ref(self.items['report.pdf']), notes, True)
        self.assertEqual(document['availability'], 'available', 'documents may carry accompanying text')
        page = self.links.link(self.ref(self.items['page.html']), notes, True)
        self.assertEqual(page['availability'], 'available', 'HTML is a document now, so it may too')

    def test_unsupported_text_is_refused_before_linking(self):
        from rag_worker.browse_locations import BrowseError
        picture = self.ref(self.items['lighthouse.png'])
        for name, status in (('latin1.txt', 422), ('large.txt', 413)):
            with self.assertRaises(BrowseError) as caught:
                self.links.link(picture, self.ref(self.items[name]), True)
            self.assertEqual(caught.exception.status, status, name)
        self.assertIsNone(self.links.association(picture)['association'])

    def test_changed_or_swapped_text_is_refused_without_reading_outside(self):
        from rag_worker.browse_locations import BrowseError
        picture, notes = self.ref(self.items['lighthouse.png']), self.ref(self.items['survey.md'])
        self.links.link(picture, notes, True)
        target = self.root / 'notes' / 'survey.md'
        time.sleep(0.01)
        target.write_text('Edited after linking.\n', encoding='utf-8')
        self.assertEqual(self.links.association(picture)['association']['availability'], 'changed')
        with self.assertRaises(BrowseError) as caught:
            self.links.text(picture)
        self.assertEqual(caught.exception.status, 409)
        self.assertIn('changed after it was linked', caught.exception.detail)
        target.unlink()
        target.symlink_to(self.sentinel)
        with Spy() as spy:
            with self.assertRaises(BrowseError):
                self.links.text(picture)
            self.links.association(picture)
        self.assertFalse(spy.touched(self.sentinel_id), 'the outside sentinel was opened or read')
        self.assertEqual(self.sentinel.read_bytes(), SENTINEL)
        target.unlink()
        with self.assertRaises(BrowseError) as caught:
            self.links.text(picture)
        self.assertEqual(self.links.association(picture)['association']['availability'], 'missing')

    def test_links_end_with_either_grant_and_with_the_engine(self):
        from rag_worker.browse_associations import TextAssociations
        from rag_worker.browse_locations import BrowseError
        other_root = self.base / 'other'
        other_root.mkdir()
        (other_root / 'captions.vtt').write_text('WEBVTT\n\n00:00.000 --> 00:01.000\nHello\n', encoding='utf-8')
        other = self.grant(other_root)
        captions = self.ref(self.items_of(other)[0])
        picture = self.ref(self.items['lighthouse.png'])
        link = self.links.link(picture, captions, True)
        self.assertEqual(link['text']['locationName'], 'other', 'a text from another granted folder can be linked explicitly')
        self.assertIn('Hello', self.links.text(picture)['text'])
        self.registry.revoke(other)
        self.assertEqual(self.links.association(picture)['association']['availability'], 'missing')
        with self.assertRaises(BrowseError) as caught:
            self.links.text(picture)
        self.assertEqual(caught.exception.status, 404)
        self.links.forget(other)
        self.assertIsNone(self.links.association(picture)['association'])
        # A new engine (fresh registry and links) remembers nothing.
        self.links.link(picture, self.ref(self.items['survey.md']), True)
        fresh = TextAssociations(self.registry, self.sources)
        self.assertIsNone(fresh.association(picture)['association'])

    def test_changed_target_refuses_previously_linked_text(self):
        from rag_worker.browse_locations import BrowseError
        picture = self.ref(self.items['lighthouse.png'])
        self.links.link(picture, self.ref(self.items['survey.md']), True)
        (self.root / 'lighthouse.png').write_bytes(b'replaced source')
        with self.assertRaises(BrowseError):
            self.links.text(picture)

    def test_unlink_and_bounded_link_count(self):
        from rag_worker.browse_associations import TextAssociations
        from rag_worker.browse_locations import BrowseError
        picture, quay, notes = self.ref(self.items['lighthouse.png']), self.ref(self.items['quay.png']), self.ref(self.items['survey.md'])
        bounded = TextAssociations(self.registry, self.sources, max_links=1)
        bounded.link(picture, notes, True)
        bounded.link(picture, self.ref(self.items['lighthouse.txt']), True)  # replacing is not growth
        with self.assertRaises(BrowseError) as caught:
            bounded.link(quay, notes, True)
        self.assertEqual(caught.exception.status, 409)
        self.assertEqual(bounded.unlink(picture)['removed'], True)
        self.assertEqual(bounded.unlink(picture)['removed'], False)
        bounded.link(quay, notes, True)
        self.assertEqual(bounded.association(quay)['association']['text']['name'], 'survey.md')


class AssociationRouteTests(unittest.TestCase):
    CONTROL = 'c' * 16 + '0123456789abcdef' * 3

    def test_routes_take_references_and_confirmation_only(self):
        base = scratch()
        self.addCleanup(shutil.rmtree, base, ignore_errors=True)
        (base / 'data').mkdir(mode=0o700)
        (base / 'granted').mkdir()
        png(base / 'granted' / 'a.png')
        (base / 'granted' / 'a-notes.md').write_text('# Heading\n<b>bold</b>\n', encoding='utf-8')
        (base / 'outside').mkdir()
        (base / 'outside' / 'secret.txt').write_bytes(SENTINEL)
        env = {key: value for key, value in os.environ.items() if not key.startswith('SESSION_SEARCH_')}
        env.update(SESSION_SEARCH_DESKTOP='1', SESSION_SEARCH_DATA=str(base / 'data'), SESSION_SEARCH_PORT='19876',
                   SESSION_SEARCH_TOKEN='synthetic-launch-token', SESSION_SEARCH_VERSION='test-version', HF_HOME=str(base / 'models'),
                   PYTHONPATH=os.pathsep.join(filter(None, [str(ROOT), os.environ.get('PYTHONPATH', '')])), PYTHONDONTWRITEBYTECODE='1',
                   TEST_BASE=str(base), TEST_CONTROL=self.CONTROL, SESSION_SEARCH_BROWSE_CONTROL=self.CONTROL)
        body = textwrap.dedent('''
            base = Path(os.environ['TEST_BASE'])
            def post(route, value, headers=AUTH):
                return record(client.post(route, json=value, headers=headers))
            location = grant(base / 'granted').json()['locationId']
            settle(location)
            items = {item['name']: item for item in get(f'/api/browse/locations/{location}/items', limit=250).json()['items']}
            ref = lambda item: {key: item[key] for key in ('locationId', 'itemId', 'revision')}
            picture, notes = ref(items['a.png']), ref(items['a-notes.md'])
            route = f"/api/browse/items/{picture['locationId']}/{picture['itemId']}"
            none = get(route + '/association', revision=picture['revision'])
            assert none.status_code == 200 and none.json()['association'] is None, none.text
            assert get(route + '/associated-text', revision=picture['revision']).status_code == 404
            # No confirmation, a false one, a path, or an extra field: refused before anything is read.
            for value in ({'target': picture, 'text': notes}, {'target': picture, 'text': notes, 'confirmed': False},
                          {'target': picture, 'text': notes, 'confirmed': 'true'},
                          {'target': picture, 'text': {'path': str(base / 'outside' / 'secret.txt')}, 'confirmed': True},
                          {'target': picture, 'text': dict(notes, path='/'), 'confirmed': True},
                          {'target': picture, 'text': notes, 'confirmed': True, 'infer': True}):
                response = post('/api/browse/associations', value)
                assert response.status_code == 422, (value, response.status_code)
            # Ordinary authentication is required.
            assert client.post('/api/browse/associations', json={'target': picture, 'text': notes, 'confirmed': True},
                               headers={'Host': '127.0.0.1:19876'}).status_code == 401
            linked = post('/api/browse/associations', {'target': picture, 'text': notes, 'confirmed': True})
            assert linked.status_code == 200, linked.text
            assert linked.json()['remembered'] is False and linked.json()['origin'] == 'associated-source-text'
            text = get(route + '/associated-text', revision=picture['revision'])
            assert text.status_code == 200 and text.headers['content-type'].startswith('application/json'), text.headers
            assert text.json()['text'] == '# Heading\\n<b>bold</b>\\n' and text.json()['mime'] == 'text/plain'
            assert get(route + '/associated-text', revision='0' * 64).status_code == 409
            # Revoking either folder ends its links.
            assert record(client.post('/api/browse-control/revoke', json={'locationId': location},
                          headers=dict(AUTH, **{'X-MediaWell-Browse-Control': CONTROL}))).status_code == 200
            assert get(route + '/association', revision=picture['revision']).status_code == 404
            location = grant(base / 'granted').json()['locationId']
            settle(location)
            items = {item['name']: item for item in get(f'/api/browse/locations/{location}/items', limit=250).json()['items']}
            picture = ref(items['a.png'])
            again = get(f"/api/browse/items/{location}/{picture['itemId']}/association", revision=picture['revision'])
            assert again.json()['association'] is None, 'a reopened folder starts without remembered links'
            removed = post('/api/browse/associations/remove', {'target': picture})
            assert removed.status_code == 200 and removed.json()['removed'] is False
            from rag_worker import browse_api
            assert not browse_api.associations._links
            for response in (linked, text):
                assert str(base) not in response.text, 'a link response disclosed a path'
            print('ROUTES-OK')
        ''')
        result = subprocess.run([sys.executable, '-B', '-c', ENGINE_PREAMBLE + body], cwd=ROOT, env=env, text=True, capture_output=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('ROUTES-OK', result.stdout)


if __name__ == '__main__':
    unittest.main()
