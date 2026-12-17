import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', '..', 'templates', 'assets', 'scripts', 'common'))
import rides


class RideRulesTests(unittest.TestCase):
    def test_starter_roster_is_independent_and_mount_lookup_is_authoritative(self):
        first = rides.starter_rides()
        second = rides.starter_rides()
        first[0]['name'] = 'tampered'
        self.assertEqual(second[0]['name'], '青云剑')
        self.assertEqual(rides.mount_state(second, 1), (1, 8))
        self.assertIsNone(rides.mount_state(second, 99))

    def test_invalid_ids_and_mount_metadata_are_rejected(self):
        roster = rides.starter_rides()
        for value in (True, 0, -1, '1'):
            self.assertIsNone(rides.mount_state(roster, value))
        invalid = [{'rideId': 3, 'name': 'bad', 'kind': 0, 'speed': 0}]
        self.assertIsNone(rides.mount_state(invalid, 3))
        invalid[0]['speed'] = 65536
        self.assertIsNone(rides.mount_state(invalid, 3))


if __name__ == '__main__':
    unittest.main()
