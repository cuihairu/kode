import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', '..', 'templates', 'assets', 'scripts', 'common'))
import bounties


class BountyAcceptanceTests(unittest.TestCase):
    def test_entity_pending_write_excludes_concurrent_acceptors(self):
        self.assertEqual(bounties.can_accept(0, 10, 20, 0), (True, ''))
        self.assertEqual(bounties.can_accept(0, 10, 21, 0, True), (False, 'acceptance-pending'))

    def test_existing_open_status_and_self_accept_gates_remain(self):
        self.assertEqual(bounties.can_accept(1, 10, 20, 0), (False, 'not-open'))
        self.assertEqual(bounties.can_accept(0, 10, 10, 0), (False, 'self-accept'))


if __name__ == '__main__':
    unittest.main()
