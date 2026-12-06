"""Saved organisation (organisation_store.py): galleries, playlists and links in `_multiwell/selections.md`, and a
person's categories in an item's record. Synthetic folders only; no model is called."""
import time

import yaml

from tests import test_task_runner as fixtures
from tests.test_task_runner import ONE, TWO, write
from rag_worker.browse_locations import LocationRegistry
from rag_worker.browse_sources import BrowseSources
from rag_worker.organisation_store import CHANGED, MAX_ITEMS, TOO_BIG_TO_OPEN, UNREADABLE
from rag_worker.task_runner import Place, handle
from rag_worker.task_store import TaskError
from rag_worker.vault_index import indexes

FP = 'a' * 64


def gallery(**over):
    return {'type': 'gallery', 'name': 'Canals and bridges', 'filter': {'category': 'Waterways', 'kinds': ['image']}, 'layout': 'gallery'} | over


class OrganisationTests(fixtures.Base):
    def verb(self, verb, here=(ONE, TWO), **args):
        """As main sends it: the record folder, the folders that are here, and the ids of every stored folder."""
        place = self.place()
        return handle(self.manager, Place(place.vault_id, place.record, tuple(f for f in place.folders if f['id'] in here), place.epoch, (ONE, TWO)), verb, args)

    @property
    def file(self):
        return self.record / '_multiwell' / 'selections.md'

    def recorded(self, rel='Canal-01.jpg'):
        write(self.one, rel, f'synthetic {rel}')
        path = f'{ONE}/{rel}'
        store = self.store()
        record = store.create(store.identify(path))
        digest = record.meta['fingerprint']
        record.add_machine_revision('tags', 'bridge, canal', model='fake-reader', instruction_version='tags.1', input_digest=digest)
        record.add_machine_revision('description', 'A footbridge crosses a canal.', model='fake-reader', instruction_version='describe.1', input_digest=digest)
        record.set_tags(['my walk'])
        record.set_notes('Taken on the towpath.')
        store.save(record)
        return path

    def test_selection_reopens_mixed_originals_without_writing_item_records(self):
        paths = [f'{ONE}/Canal.jpg', f'{ONE}/Interview.wav', f'{TWO}/Notes.pdf']
        for folder, name in ((self.one, 'Canal.jpg'), (self.one, 'Interview.wav'), (self.two, 'Notes.pdf')):
            write(folder, name, f'synthetic {name}')
        items = [{'path': paths[0]}, {'path': paths[1], 'place': {'start': 2.5, 'end': 5}},
                 {'path': paths[2], 'place': {'page': 3}}, {'path': paths[2], 'place': {'page': 3, 'figure': 2}}]
        draft = {'type': 'selection', 'name': 'The canal', 'items': items}
        before = self.tree()
        saved = self.verb('saveOrganisation', entry=draft, revision=None)
        entry = saved['entry']
        self.assertEqual(self.verb('organisations')['entries'], [entry])
        self.assertEqual(self.verb('organisations')['selection_states'][entry['id']], ['available'] * 4)
        self.assertEqual([item['path'] for item in entry['items']], [*paths, paths[2]])
        self.assertEqual([item.get('place') for item in entry['items']], [item.get('place') for item in items])
        self.assertEqual([item['fingerprint'] for item in entry['items']],
                         [self.store().identify(item['path']).fingerprint for item in items])
        self.assertEqual(self.records(), [])
        self.assertEqual(self.tree(), before)
        self.assertIn('page 3, Figure 2', self.file.read_text())

        other_id = '3' * 32
        indexes.open(other_id)
        self.addCleanup(indexes.close, other_id)
        here = self.place()
        other = Place(other_id, here.record, here.folders, here.epoch, (ONE, TWO))
        self.assertEqual(handle(self.manager, other, 'organisations', {})['entries'], [])
        with self.assertRaisesRegex(TaskError, 'no longer exists'):
            handle(self.manager, other, 'removeOrganisation', {'id': entry['id'], 'revision': saved['revision']})
        with self.assertRaisesRegex(TaskError, 'no longer exists'):
            handle(self.manager, other, 'saveOrganisation', {
                'entry': draft | {'id': entry['id']}, 'revision': saved['revision']})


        (self.two / 'Notes.pdf').rename(self.two / 'Moved Notes.pdf')
        found = self.verb('organisations')
        self.assertEqual(found['entries'][0]['items'], entry['items'])
        self.assertEqual(found['selection_states'][entry['id']], ['available', 'available', 'missing', 'missing'])
        write(self.two, 'Notes.pdf', 'a replacement at the same path')
        draft = {'id': entry['id'], 'type': 'selection', 'name': 'Canal survey', 'items': entry['items'][::-1]}
        with self.assertRaisesRegex(TaskError, 'changed since it was shown'):
            self.verb('saveOrganisation', entry=draft, revision=None)
        with self.assertRaisesRegex(TaskError, 'not in this vault'):
            self.verb('saveOrganisation', entry=draft | {'items': [{'path': f'{"3" * 32}/Canal.jpg'}]},
                      revision=saved['revision'])
        with self.assertRaisesRegex(TaskError, 'changed'):
            self.verb('saveOrganisation', entry={'type': 'selection', 'name': 'Another', 'items': [entry['items'][2]]},
                      revision=saved['revision'])
        moved = self.verb('saveOrganisation', entry=draft, revision=saved['revision'])
        found = self.verb('organisations')
        self.assertEqual(found['entries'][0]['items'], entry['items'][::-1])
        self.assertEqual(found['selection_states'][entry['id']], ['changed', 'changed', 'available', 'available'])
        self.verb('removeOrganisation', id=entry['id'], revision=moved['revision'])
        self.assertEqual(self.records(), [])
        self.assertEqual((self.two / 'Moved Notes.pdf').read_text(), 'synthetic Notes.pdf')
        self.assertEqual((self.two / 'Notes.pdf').read_text(), 'a replacement at the same path')

    def test_a_saved_gallery_reads_back_with_its_category_kind_and_layout(self):
        self.assertEqual(self.verb('organisations'), {'entries': [], 'revision': None})
        saved = self.verb('saveOrganisation', entry=gallery(), revision=None)
        entry = saved['entry']
        self.assertRegex(entry['id'], r'^[0-9a-f]{16}$')
        self.assertEqual((entry['name'], entry['filter'], entry['layout']), ('Canals and bridges', {'category': 'Waterways', 'kinds': ['image']}, 'gallery'))
        again = self.verb('organisations')
        self.assertEqual(again['entries'], [entry])
        self.assertEqual(again['revision'], saved['revision'])
        # Renaming keeps its id and when it was made; the revision moves on.
        renamed = self.verb('saveOrganisation', entry=entry | {'name': 'Bridges'}, revision=again['revision'])
        self.assertEqual((renamed['entry']['id'], renamed['entry']['created_at'], renamed['entry']['name']), (entry['id'], entry['created_at'], 'Bridges'))
        self.assertNotEqual(renamed['revision'], again['revision'])
        removed = self.verb('removeOrganisation', id=entry['id'], revision=renamed['revision'])
        self.assertEqual(removed['entries'], [])
        self.assertEqual(self.verb('organisations')['entries'], [])

    def test_saved_gallery_filter_after_category_save(self):
        composed, decomposed = 'Café', 'Cafe\u0301'
        saved = self.verb('saveOrganisation', entry=gallery(filter={'category': decomposed, 'kinds': ['image']}),
                          revision=None)['entry']
        gallery_bytes = self.file.read_bytes()

        path = self.recorded()
        store = self.store()
        record = store.load(path)
        record.set_tags([decomposed])  # An item saved before category writes composed Unicode.
        store.save(record)

        def gallery_paths(entry):
            tag_filter = entry['filter']
            page = handle(self.manager, self.place(), 'archiveItems',
                          {'tag': tag_filter['category'], 'kinds': tag_filter['kinds']})
            return [item['path'] for item in page['items']]

        self.assertEqual(gallery_paths(saved), [path])
        self.verb('setCategories', path=path, tags=[decomposed], revision=record._base)
        self.assertEqual(store.load(path).tags, [composed])
        record_file = self.record / store.record_file(path)
        record_bytes = record_file.read_bytes()
        reopened, = self.verb('organisations')['entries']
        self.assertEqual(reopened['filter'], {'category': decomposed, 'kinds': ['image']})
        self.assertEqual(gallery_paths(reopened), [path])
        self.assertEqual(gallery_paths(reopened | {'filter': reopened['filter'] | {'category': composed}}), [path])
        self.assertEqual(self.file.read_bytes(), gallery_bytes)
        self.assertEqual(record_file.read_bytes(), record_bytes)

    def test_archive_matches_person_spelling_but_keeps_model_tags_exact(self):
        composed, decomposed = 'Café', 'Cafe\u0301'
        store = self.store()

        def record_with_tag(name, tag, *, model=False):
            write(self.one, name)
            path = f'{ONE}/{name}'
            record = store.create(store.identify(path))
            if model:
                record.add_machine_revision('tags', tag, model='fake-reader', instruction_version='tags.1',
                                            input_digest=record.meta['fingerprint'])
            else:
                record.set_tags([tag])
            store.save(record)
            return path

        person = record_with_tag('a-person.jpg', decomposed)
        audio = record_with_tag('b-person.wav', composed)
        model_composed = record_with_tag('c-model.jpg', composed, model=True)
        model_decomposed = record_with_tag('d-model.jpg', decomposed, model=True)

        for tag, model_path in ((composed, model_composed), (decomposed, model_decomposed)):
            with self.subTest(tag=tag):
                query = {'tag': tag, 'kinds': ['image']}
                page = handle(self.manager, self.place(), 'archiveItems', query)
                self.assertEqual([(item['path'], item['tags'], item['person']) for item in page['items']],
                                 [(person, [decomposed], [decomposed]), (model_path, [tag], [])])
                self.assertCountEqual(page['categories'], [composed, decomposed])
                self.assertIsNone(page['nextOffset'])
                both_kinds = handle(self.manager, self.place(), 'archiveItems', {'tag': tag})
                self.assertEqual([item['path'] for item in both_kinds['items']], [person, audio, model_path])
                different_case = handle(self.manager, self.place(), 'archiveItems', query | {'tag': tag.lower()})
                self.assertEqual(different_case['items'], [])

    def test_saved_gallery_pages_legacy_and_new_tags_after_vault_reopen(self):
        composed, decomposed, other_accent = 'Café', 'Cafe\u0301', 'Cafè'
        saved = self.verb('saveOrganisation', entry=gallery(filter={'category': decomposed, 'kinds': ['image']}),
                          revision=None)['entry']
        store = self.store()

        def source(name):
            write(self.one, name)
            return f'{ONE}/{name}'

        paths = []
        for number in range(42):
            path = source(f'{number:03}-study.jpg')
            paths.append(path)
            if number % 2 == 0:
                record = store.create(store.identify(path))
                record.set_tags([decomposed])
                store.save(record)
            else:
                self.verb('setCategories', path=path, tags=[decomposed], revision=None)
            self.assertEqual(store.load(path).tags, [composed if number % 2 else decomposed])

        different = source('040-study-other-accent.jpg')
        self.verb('setCategories', path=different, tags=[other_accent], revision=None)
        files = [self.file, *(self.record / store.record_file(path) for path in [*paths, different])]
        before = {file: file.read_bytes() for file in files}
        store.close()

        for after_reopen in (False, True):
            with self.subTest(after_reopen=after_reopen):
                if after_reopen:
                    indexes.close(fixtures.VAULT)
                    indexes.open(fixtures.VAULT)
                entry, = self.verb('organisations')['entries']
                self.assertEqual(entry, saved)
                query = {'tag': entry['filter']['category'], 'kinds': entry['filter']['kinds']}
                first = handle(self.manager, self.place(), 'archiveItems', query)
                self.assertEqual([item['path'] for item in first['items']], paths[:40])
                self.assertEqual(first['nextOffset'], 40)
                second = handle(self.manager, self.place(), 'archiveItems', query | {'offset': first['nextOffset']})
                self.assertEqual([item['path'] for item in second['items']], paths[40:])
                self.assertIsNone(second['nextOffset'])
                alternate = handle(self.manager, self.place(), 'archiveItems', query | {'tag': other_accent})
                self.assertEqual([item['path'] for item in alternate['items']], [different])
                self.assertEqual({file: file.read_bytes() for file in files}, before)

    def test_nested_invalid_media_kind_refuses_read_and_write_without_changing_saved_file(self):
        saved = self.verb('saveOrganisation', entry=gallery(), revision=None)
        good = self.file.read_bytes()
        with self.assertRaisesRegex(TaskError, 'Choose a kind of file'):
            self.verb('saveOrganisation', entry=gallery(filter={'kinds': [{'kind': 'image'}]}),
                      revision=saved['revision'])
        self.assertEqual(self.file.read_bytes(), good)

        store = self.store()
        previous = store.load_vault_file('selections')
        previous.meta['entries'][0]['filter']['kinds'] = [['image']]
        store.save(previous)
        damaged = self.file.read_bytes()
        for verb, args in [('organisations', {}),
                           ('saveOrganisation', {'entry': gallery(), 'revision': previous._base})]:
            with self.subTest(verb=verb):
                with self.assertRaises(TaskError) as caught:
                    self.verb(verb, **args)
                self.assertEqual(str(caught.exception), UNREADABLE)
                self.assertEqual(self.file.read_bytes(), damaged)

    def test_selection_survives_a_legacy_organisation_write(self):
        saved = self.verb('saveOrganisation', entry=gallery(), revision=None)
        picture = self.recorded()
        selection = self.verb('saveOrganisation', revision=saved['revision'],
                              entry={'type': 'selection', 'name': 'Canal', 'items': [{'path': picture}]})['entry']
        store = self.store()
        legacy = store.load_vault_file('selections')
        self.assertEqual(legacy.meta['entries'], [saved['entry']])
        # The old organisation writer updates entries and regenerates the body, preserving other metadata.
        legacy.meta['entries'][0]['name'] = 'Cropped views'
        legacy.body = '# Saved organisation\n\n## Galleries\n\n- Cropped views\n'
        store.save(legacy)

        result = self.verb('organisations')
        self.assertEqual(result['entries'], [saved['entry'] | {'name': 'Cropped views'}, selection])
        reordered = self.verb('saveOrganisation', entry=selection | {'name': 'Canal study'},
                              revision=result['revision'])
        self.assertEqual(reordered['entry']['items'], selection['items'])
        self.assertIn('Canal study', self.file.read_text())

    def test_selection_refuses_a_replacement_after_the_viewer_checked_the_original(self):
        name = 'Canal.jpg'
        write(self.one, name, 'original picture')
        registry = LocationRegistry()
        self.addCleanup(registry.close)
        info = self.one.stat()
        location = registry.grant(str(self.one), str(info.st_dev), str(info.st_ino))['locationId']
        deadline = time.monotonic() + 5
        while registry.state(location)['discovery'] == 'running' and time.monotonic() < deadline:
            time.sleep(0.01)
        row, = registry.page(location)['items']
        checked = BrowseSources(registry).inspect(location, row['itemId'], row['revision'])
        draft = {'type': 'selection', 'name': 'Canal', 'items': [
            {'path': f'{ONE}/{name}', 'source_stamp': checked['sourceStamp']}]}
        first = self.verb('saveOrganisation', entry=draft, revision=None)
        before = self.file.read_bytes()

        (self.one / name).rename(self.one / 'Old Canal.jpg')
        write(self.one, name, 'replacement at the old path')
        with self.assertRaisesRegex(TaskError, 'changed before it could be saved'):
            self.verb('saveOrganisation', entry=draft | {'name': 'Another'}, revision=first['revision'])
        self.assertEqual(self.file.read_bytes(), before)

    def test_playlists_and_links_keep_order_anchors_and_fingerprints(self):
        path = self.recorded()
        fingerprint = self.store().load(path).meta['fingerprint']
        items = [{'path': f'{ONE}/Interview-01.wav', 'fingerprint': FP, 'place': {'start': 760, 'end': 805.5}},
                 {'path': path, 'place': {'page': 4}}, {'path': f'{TWO}/Workshop.pptx', 'fingerprint': FP, 'place': {'slide': 2}}]
        saved = self.verb('saveOrganisation', entry={'type': 'playlist', 'name': 'Voices about the canal', 'items': items}, revision=None)
        self.assertEqual([item['path'] for item in saved['entry']['items']], [item['path'] for item in items])
        self.assertEqual(saved['entry']['items'][1]['fingerprint'], fingerprint, 'an item without a fingerprint takes its record\'s')
        link = self.verb('saveOrganisation', entry={'type': 'link', 'name': 'Bridge in the interview', 'items': items[:2]}, revision=saved['revision'])
        self.assertEqual(len(self.verb('organisations')['entries']), 2)
        with self.assertRaises(TaskError):   # a link joins exactly two places
            self.verb('saveOrganisation', entry={'type': 'link', 'name': 'Three', 'items': items}, revision=link['revision'])
        with self.assertRaises(TaskError):   # an item with neither a fingerprint nor a record
            self.verb('saveOrganisation', entry={'type': 'playlist', 'name': 'No record', 'items': [{'path': f'{ONE}/never.jpg'}]}, revision=link['revision'])

    # ---- ticket 15: playlists of source moments, in order, and links across media ----

    def playlist(self):
        """Three originals with records, and a playlist of a moment, a page and a picture in that order."""
        moment, page, picture = (self.recorded(rel) for rel in ('Interview-01.wav', 'Notes.pdf', 'Canal-01.jpg'))
        items = [{'path': moment, 'place': {'start': 760, 'end': 805}}, {'path': page, 'place': {'page': 3}}, {'path': picture}]
        return self.verb('saveOrganisation', entry={'type': 'playlist', 'name': 'Voices about the canal', 'items': items}, revision=None)

    def test_moving_a_moment_reorders_the_saved_playlist_and_keeps_each_anchor_and_fingerprint(self):
        saved = self.playlist()
        entry = saved['entry']
        fingerprints = {item['path']: item['fingerprint'] for item in entry['items']}
        self.assertEqual(fingerprints, {path: self.store().load(path).meta['fingerprint'] for path in fingerprints}, 'each anchor takes its record\'s fingerprint')
        # Move down the first, as the window sends it: the whole entry, items in their new order, the revision shown.
        moved = entry | {'items': [entry['items'][1], entry['items'][0], entry['items'][2]]}
        after = self.verb('saveOrganisation', entry=moved, revision=saved['revision'])
        again = self.verb('organisations')
        self.assertEqual(again['revision'], after['revision'])
        stored = again['entries'][0]
        self.assertEqual((stored['id'], stored['created_at']), (entry['id'], entry['created_at']))
        self.assertEqual([item.get('place') for item in stored['items']], [{'page': 3}, {'start': 760, 'end': 805}, None])
        self.assertEqual({item['path']: item['fingerprint'] for item in stored['items']}, fingerprints, 'a move keeps each fingerprint')
        self.assertIn('1. ' + entry['items'][1]['path'] + ', page 3', self.file.read_text(), 'the readable list follows the new order')
        # A second move named with the revision shown before the first is refused, and the order stays as saved.
        with self.assertRaises(TaskError) as refused:
            self.verb('saveOrganisation', entry=entry, revision=saved['revision'])
        self.assertEqual(str(refused.exception), CHANGED)
        self.assertEqual(self.verb('organisations')['entries'][0]['items'], stored['items'])

    def test_a_link_joins_exactly_two_anchors_across_media(self):
        picture, moment = self.recorded('Canal-01.jpg'), self.recorded('Interview-01.wav')
        pair = [{'path': picture}, {'path': moment, 'place': {'start': 760, 'end': 760}}]
        link = self.verb('saveOrganisation', entry={'type': 'link', 'name': 'Bridge in the interview', 'items': pair}, revision=None)['entry']
        self.assertEqual([(item['path'], item.get('place')) for item in link['items']], [(picture, None), (moment, {'start': 760, 'end': 760})])
        self.assertEqual([item['fingerprint'] for item in link['items']], [self.store().load(p).meta['fingerprint'] for p in (picture, moment)])
        revision = self.verb('organisations')['revision']
        for items in ([pair[0]], pair + [pair[0]], []):
            with self.assertRaisesRegex(TaskError, 'joins two places', msg=len(items)):
                self.verb('saveOrganisation', entry={'type': 'link', 'name': f'Link {len(items)}', 'items': items}, revision=revision)
        with self.assertRaisesRegex(TaskError, 'joins two places'):
            self.verb('saveOrganisation', entry={'type': 'link', 'name': 'No items'}, revision=revision)

    def test_a_moment_whose_original_changed_is_reported_not_rekeyed(self):
        """What the engine does: the playlist keeps the fingerprint it was made with, the record keeps the one it was made
        with, and itemRecord compares the original's bytes now with the record's and says `changed`. Nothing is re-keyed
        or dropped, so the window can tell the person before opening a moment that may no longer be at its place."""
        saved = self.playlist()
        moment = saved['entry']['items'][0]
        write(self.one, 'Interview-01.wav', 'synthetic Interview-01.wav, edited and shorter')
        seen = self.verb('itemRecord', path=moment['path'])
        self.assertEqual((seen['original'], seen['checked']), ('changed', True))
        self.assertEqual(seen['fingerprint'], moment['fingerprint'], 'the record still names the bytes the moment was made on')
        self.assertEqual(self.verb('organisations')['entries'][0]['items'][0], moment, 'the saved moment is kept as it was')
        # An unchanged original reads as available, with the same fingerprint as its anchor.
        same = self.verb('itemRecord', path=saved['entry']['items'][1]['path'])
        self.assertEqual((same['original'], same['fingerprint']), ('available', saved['entry']['items'][1]['fingerprint']))

    def test_an_empty_or_unusable_name_is_refused(self):
        for name in ('', '   ', None, 7, 'x' * 121, 'two\nlines'):
            with self.assertRaises(TaskError, msg=repr(name)):
                self.verb('saveOrganisation', entry=gallery(name=name), revision=None)
        self.assertFalse(self.file.exists(), 'nothing was written')
        saved = self.verb('saveOrganisation', entry=gallery(name='  Canals  '), revision=None)
        self.assertEqual(saved['entry']['name'], 'Canals')
        with self.assertRaisesRegex(TaskError, 'already saved'):
            self.verb('saveOrganisation', entry=gallery(name='canals'), revision=saved['revision'])

    def test_a_stale_revision_is_a_conflict_and_changes_nothing(self):
        first = self.verb('saveOrganisation', entry=gallery(), revision=None)
        with self.assertRaises(TaskError) as refused:
            self.verb('saveOrganisation', entry=gallery(name='Another'), revision=None)   # shown before the first save
        self.assertEqual(str(refused.exception), CHANGED)
        before = self.file.read_bytes()
        for stale in ('b' * 64, None, 7):
            with self.assertRaises(TaskError):
                self.verb('saveOrganisation', entry=gallery(name='Another'), revision=stale)
            with self.assertRaises(TaskError):
                self.verb('removeOrganisation', id=first['entry']['id'], revision=stale)
        self.assertEqual(self.file.read_bytes(), before)
        with self.assertRaises(TaskError):   # an id that is not saved
            self.verb('saveOrganisation', entry=gallery(id='0' * 16), revision=first['revision'])

    def test_paths_outside_the_vault_folders_and_bad_fields_are_refused(self):
        for path in ('../one/a.jpg', f'{"3" * 32}/a.jpg', f'/{ONE}/a.jpg', '_multiwell/tasks.md', f'{ONE}/_multiwell/x.jpg', ONE,
                     f'{ONE}/../{TWO}/a.jpg', f'{ONE}/dump.sql.jpg', f'{ONE}/notes.exe', None, 7, f'{ONE}/' + 'x' * 5000 + '.jpg', '~/a.jpg'):
            with self.assertRaises(TaskError, msg=repr(path)):
                self.verb('saveOrganisation', entry={'type': 'playlist', 'name': 'P', 'items': [{'path': path, 'fingerprint': FP}]}, revision=None)
        bad_entries = [gallery(type='album'), gallery(layout='grid'), gallery(filter={'kinds': ['sql']}), gallery(filter={'kinds': []}),
                       gallery(filter={'category': ''}), gallery(filter={'where': 'x'}), gallery(extra=1), 'gallery', None,
                       {'type': 'playlist', 'name': 'P', 'items': [{'path': f'{ONE}/a.wav', 'fingerprint': 'short'}]},
                       {'type': 'playlist', 'name': 'P', 'items': [{'path': f'{ONE}/a.wav', 'fingerprint': FP, 'place': {'start': 5, 'end': 2}}]},
                       {'type': 'playlist', 'name': 'P', 'items': [{'path': f'{ONE}/a.wav', 'fingerprint': FP, 'place': {'start': float('nan'), 'end': 2}}]},
                       {'type': 'playlist', 'name': 'P', 'items': [{'path': f'{ONE}/a.pdf', 'fingerprint': FP, 'place': {'page': 0}}]},
                       {'type': 'playlist', 'name': 'P', 'items': [{'path': f'{ONE}/a.pdf', 'fingerprint': FP, 'place': {'page': 2, 'slide': 1}}]},
                       {'type': 'playlist', 'name': 'P', 'items': [{'path': f'{ONE}/a.pdf', 'fingerprint': FP, 'place': {'slide': True}}]},
                       {'type': 'playlist', 'name': 'P', 'items': [{'path': f'{ONE}/a.pdf', 'fingerprint': FP, 'note': 'x'}]}]
        for entry in bad_entries:
            with self.assertRaises(TaskError, msg=repr(entry)):
                self.verb('saveOrganisation', entry=entry, revision=None)
        self.assertFalse(self.file.exists())
        # An item in a stored folder that is away is still in the vault.
        self.verb('saveOrganisation', here=(ONE,), entry={'type': 'playlist', 'name': 'Away', 'items': [{'path': f'{TWO}/a.wav', 'fingerprint': FP}]}, revision=None)

    def test_more_than_500_items_are_refused(self):
        items = [{'path': f'{ONE}/p-{n}.jpg', 'fingerprint': FP} for n in range(MAX_ITEMS + 1)]
        with self.assertRaisesRegex(TaskError, 'at most 500'):
            self.verb('saveOrganisation', entry={'type': 'playlist', 'name': 'Many', 'items': items}, revision=None)
        self.assertFalse(self.file.exists())
        saved = self.verb('saveOrganisation', entry={'type': 'playlist', 'name': 'Many', 'items': items[:MAX_ITEMS]}, revision=None)
        self.assertEqual(len(saved['entry']['items']), MAX_ITEMS)

    def test_the_file_stays_readable_yaml_and_a_regenerated_list(self):
        saved = self.verb('saveOrganisation', entry=gallery(), revision=None)
        self.verb('saveOrganisation', entry={'type': 'playlist', 'name': 'Voices', 'items': [{'path': f'{ONE}/Interview-01.wav', 'fingerprint': FP, 'place': {'start': 760, 'end': 805}}]}, revision=saved['revision'])
        text = self.file.read_text()
        self.assertTrue(text.startswith('---\n'))
        front, body = text[4:].split('\n---\n', 1)
        meta = yaml.safe_load(front)
        self.assertEqual((meta['schema_version'], meta['vault_file']), (1, 'selections'))
        self.assertEqual([entry['name'] for entry in meta['entries']], ['Canals and bridges', 'Voices'])
        self.assertIn('## Galleries', body)
        self.assertIn('- **Canals and bridges**: pictures in the category “Waterways”, shown as a gallery', body)
        self.assertIn('## Playlists', body)
        self.assertIn(f'1. {ONE}/Interview-01.wav from 12:40 to 13:25', body)
        # A hand edit to the body is replaced by the list on the next save; the front matter is what counts.
        self.file.write_text(text.replace('## Playlists', '## Edited by hand'))
        revision = self.verb('organisations')['revision']
        self.verb('removeOrganisation', id=meta['entries'][1]['id'], revision=revision)
        after = self.file.read_text()
        self.assertNotIn('Edited by hand', after)
        self.assertNotIn('Voices', after)

    def test_a_malformed_file_is_reported_and_left_alone(self):
        saved = self.verb('saveOrganisation', entry=gallery(), revision=None)
        good = self.file.read_text()
        for damaged in (good.replace('type: gallery', 'type: album'), good.replace('name: Canals and bridges', 'name: ""'),
                        good.replace('vault_file: selections', 'vault_file: works'), '---\nentries: [unclosed\n---\n',
                        good.replace('entries:', 'entries: {}\nold_entries:'), 'no front matter at all\n',
                        good.replace(f"id: {saved['entry']['id']}", 'id: ../../etc')):
            self.file.write_text(damaged)
            with self.assertRaises(TaskError, msg=damaged) as refused:
                self.verb('organisations')
            self.assertEqual(str(refused.exception), UNREADABLE)
            with self.assertRaises(TaskError):
                self.verb('saveOrganisation', entry=gallery(name='Another'), revision=None)
            self.assertEqual(self.file.read_text(), damaged, 'a damaged file is never overwritten')
        self.file.write_text(good.replace('schema_version: 1', 'schema_version: 2'))
        with self.assertRaisesRegex(TaskError, 'newer version'):
            self.verb('organisations')

    def test_a_second_entries_key_is_refused_never_read_as_empty_or_overwritten(self):
        saved = self.verb('saveOrganisation', entry=gallery(), revision=None)
        text = self.file.read_text()
        self.file.write_text(text.replace('\n---\n', '\nentries: []\n---\n', 1))
        before = self.file.read_bytes()
        with self.assertRaises(TaskError) as refused:
            self.verb('organisations')
        self.assertEqual(str(refused.exception), UNREADABLE)
        for revision in (saved['revision'], None):
            with self.assertRaises(TaskError):
                self.verb('saveOrganisation', entry=gallery(name='Another'), revision=revision)
        self.assertEqual(self.file.read_bytes(), before, 'the real entries are never overwritten')

    def test_oversized_files_and_fields_are_refused_before_they_reach_the_window(self):
        saved = self.verb('saveOrganisation', entry=gallery(), revision=None)
        good = self.file.read_text()
        created = yaml.safe_load(good[4:].split('\n---\n', 1)[0])['entries'][0]['created_at']
        # A file larger than the most an answer may carry is not parsed at all.
        self.file.write_text(good.replace(f"created_at: '{created}'", f"created_at: '{'2' * (4 * 1024 * 1024)}'"))
        before = self.file.read_bytes()
        with self.assertRaises(TaskError) as refused:
            self.verb('organisations')
        self.assertEqual(str(refused.exception), TOO_BIG_TO_OPEN)
        with self.assertRaises(TaskError):
            self.verb('saveOrganisation', entry=gallery(name='Another'), revision=saved['revision'])
        self.assertEqual(self.file.read_bytes(), before)
        # Dates are short ISO times; anything else is a damaged file.
        for date in ('2' * 1000, 'yesterday', '2026-11-11'):
            self.file.write_text(good.replace(f"created_at: '{created}'", f"created_at: '{date}'"))
            with self.assertRaises(TaskError, msg=date) as refused:
                self.verb('organisations')
            self.assertEqual(str(refused.exception), UNREADABLE)
        # A file under the byte limit whose answer, escaped for the bridge, would be over it is refused too.
        wide = [{'path': f'{ONE}/' + '界' * 1300 + f'{n}.jpg', 'fingerprint': FP} for n in range(450)]
        meta = {'schema_version': 1, 'vault_file': 'selections', 'entries': [{'id': '0' * 16, 'type': 'playlist', 'name': 'Wide', 'created_at': '2026-11-11T00:00:00Z',
                                                                            'updated_at': '2026-11-11T00:00:00Z', 'items': wide}]}
        self.file.write_text('---\n' + yaml.safe_dump(meta, allow_unicode=True) + '---\n')
        self.assertLess(self.file.stat().st_size, 3 * 1024 * 1024)
        with self.assertRaises(TaskError) as refused:
            self.verb('organisations')
        self.assertEqual(str(refused.exception), TOO_BIG_TO_OPEN)
        self.file.unlink()
        with self.assertRaisesRegex(TaskError, 'too much saved organisation'):
            self.verb('saveOrganisation', entry={'type': 'playlist', 'name': 'Wide', 'items': wide}, revision=None)
        self.assertFalse(self.file.exists())

    def test_names_cannot_restructure_the_readable_list(self):
        name = 'Bridges](javascript:x) **bold** _x_ #1 <b>|`'
        self.verb('saveOrganisation', entry=gallery(name=name, filter={'category': '*Waterways*'}), revision=None)
        body = self.file.read_text().split('\n---\n', 1)[1]
        line = next(line for line in body.splitlines() if line.startswith('- **'))
        self.assertIn(r'Bridges\](javascript:x) \*\*bold\*\* \_x\_ \#1 \<b\>\|\`', line)
        self.assertIn(r'“\*Waterways\*”', line)
        self.assertEqual(self.verb('organisations')['entries'][0]['name'], name, 'the front matter keeps the name as typed')

    def test_person_categories_leave_machine_tags_and_notes_untouched(self):
        path = self.recorded()
        store = self.store()
        before = store.load(path)
        machine, notes, body = before.meta['machine'], before.notes, before.body
        answer = self.verb('setCategories', path=path, tags=['Waterways', ' Bridges ', 'Waterways'], revision=before._base)
        self.assertEqual(answer['tags'], {'person': ['Waterways', 'Bridges'], 'machine': ['bridge', 'canal']})
        after = self.store().load(path)
        self.assertEqual(after.tags, ['Waterways', 'Bridges'])
        self.assertEqual((after.meta['machine'], after.notes, after.body), (machine, notes, body))
        self.assertEqual(after._base, answer['revision'])
        with self.assertRaisesRegex(TaskError, 'changed since it was shown'):
            self.verb('setCategories', path=path, tags=['Streets'], revision=before._base)
        self.assertEqual(self.store().load(path).tags, ['Waterways', 'Bridges'])
        for bad in ('Waterways', [''], ['x' * 201], ['a\nb'], [7], ['t'] * 201):
            with self.assertRaises(TaskError, msg=repr(bad)):
                self.verb('setCategories', path=path, tags=bad, revision=answer['revision'])
        with self.assertRaises(TaskError):
            self.verb('setCategories', path=f'{"3" * 32}/Canal-01.jpg', tags=['x'], revision=None)

    def test_categories_on_an_item_without_a_record_make_one_only_when_its_folder_is_here(self):
        write(self.one, 'Street-02.jpg', 'synthetic street')
        path = f'{ONE}/Street-02.jpg'
        with self.assertRaisesRegex(TaskError, 'not connected'):
            self.verb('setCategories', here=(TWO,), path=path, tags=['Streets'], revision=None)
        self.assertIsNone(self.store().load(path))
        answer = self.verb('setCategories', path=path, tags=['Streets'], revision=None)
        self.assertEqual(self.store().load(path).tags, ['Streets'])
        self.assertEqual(self.tree()[str(self.one / 'Street-02.jpg')], b'synthetic street', 'the original is unchanged')
        # A record of an away folder can still be given categories: only the record folder is written.
        self.assertTrue(self.verb('setCategories', here=(), path=path, tags=['Streets', 'Night'], revision=answer['revision'])['saved'])

    def test_archive_items_say_which_categories_are_the_persons_and_filter_by_kind(self):
        path = self.recorded()
        write(self.one, 'Interview-01.wav', 'synthetic audio')
        store = self.store()
        store.save(store.create(store.identify(f'{ONE}/Interview-01.wav')))
        with indexes.using(fixtures.VAULT):
            page = handle(self.manager, self.place(), 'archiveItems', {'kinds': ['image']})
        self.assertEqual([item['path'] for item in page['items']], [path])
        self.assertEqual(page['items'][0]['person'], ['my walk'])
        self.assertEqual(set(page['items'][0]['tags']), {'my walk', 'bridge', 'canal'})
        with self.assertRaises(TaskError):
            handle(self.manager, self.place(), 'archiveItems', {'kinds': ['sql']})

    def test_organisation_verbs_need_the_stored_folders_and_writes_take_the_control_lock(self):
        from rag_worker.task_runner import READ_ONLY_VERBS, RECORD_VERBS, VERBS
        self.assertIn('organisations', READ_ONLY_VERBS)
        for verb in ('saveOrganisation', 'removeOrganisation', 'setCategories'):
            self.assertNotIn(verb, READ_ONLY_VERBS)
        self.assertTrue({'organisations', 'saveOrganisation', 'removeOrganisation', 'setCategories'} <= RECORD_VERBS)
        self.assertEqual(VERBS['saveOrganisation'], ('entry', 'revision'))
        with self.assertRaises(TaskError):   # without the stored folder ids, as a work verb would go
            handle(self.manager, self.place(), 'organisations', {})
        with self.assertRaises(TaskError):
            self.verb('organisations', extra=1)
