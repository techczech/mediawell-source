"""Checked root availability for the folder gallery (2026-10-29 repair of review finding SPEC-4).

Discovery state is metadata that outlives the folder: after the granted directory is renamed the
state route still says `complete` and the rows still say `available`. The availability check is
the genuine answer: the granted path must still name the bound folder. It reads directory names
only and never opens, lists, hashes or reads a file.

Synthetic data only, under the repository's owned scratch folder.
"""
import os
import unittest
from unittest.mock import patch

from tests.test_browse_access import BrowseFixture, Spy, identity


class AvailabilityTests(BrowseFixture):
    def test_state_stays_complete_but_availability_reports_the_renamed_folder(self):
        state = self.grant()
        location = state['locationId']
        self.assertEqual(self.complete(location)['discovery'], 'complete')
        self.assertEqual(self.registry.availability(location)['root'], 'available')
        moved = self.base / 'moved-away'
        os.rename(self.root, moved)
        # The metadata the gallery used to trust is unchanged ...
        self.assertEqual(self.registry.state(location)['discovery'], 'complete')
        self.assertEqual({row['availability'] for row in self.items(location)}, {'available'})
        # ... the checked answer is not.
        answer = self.registry.availability(location)
        self.assertEqual(answer['root'], 'unavailable')
        self.assertEqual(set(answer), {'locationId', 'engineEpoch', 'root'})
        self.assertEqual(answer['locationId'], location)
        self.assertEqual(answer['engineEpoch'], self.registry.epoch)

    def test_replaced_folder_with_the_same_name_is_unavailable(self):
        location = self.grant()['locationId']
        self.complete(location)
        os.rename(self.root, self.base / 'old-granted')
        self.root.mkdir()
        self.assertEqual(self.registry.availability(location)['root'], 'unavailable')

    def test_folder_returning_to_its_place_is_available_again(self):
        location = self.grant()['locationId']
        self.complete(location)
        moved = self.base / 'moved-away'
        os.rename(self.root, moved)
        self.assertEqual(self.registry.availability(location)['root'], 'unavailable')
        os.rename(moved, self.root)
        self.assertEqual(self.registry.availability(location)['root'], 'available')

    def test_unknown_or_revoked_location_is_refused_like_every_other_route(self):
        from rag_worker.browse_locations import BrowseError
        location = self.grant()['locationId']
        self.registry.revoke(location)
        for value in (location, '0' * 32, 'x', None):
            with self.assertRaises(BrowseError) as raised:
                self.registry.availability(value)
            self.assertEqual(raised.exception.status, 404)

    def test_check_opens_no_file_and_lists_nothing(self):
        location = self.grant()['locationId']
        self.complete(location)
        files = {identity(path) for path in self.root.rglob('*') if path.is_file()}
        with patch('os.scandir', side_effect=AssertionError('availability must not list')), Spy() as spy:
            self.registry.availability(location)
        self.assertEqual(spy.read, [])
        self.assertFalse(files & set(spy.opened), 'availability opened a file')


if __name__ == '__main__':
    unittest.main()
