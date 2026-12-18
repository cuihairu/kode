import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', '..', 'templates', 'assets', 'scripts', 'common'))
import trading


class TradeExchangeTests(unittest.TestCase):
    def test_exchange_is_atomic_and_does_not_mutate_source_bags(self):
        left = [{'uuid': 101, 'itemId': 1, 'count': 5}]
        right = [{'uuid': 202, 'itemId': 2, 'count': 3}]
        next_uuid = iter((303, 404))
        result = trading.plan_exchange(left, right,
            [{'itemId': 1, 'count': 2}], [{'itemId': 2, 'count': 1}], 20,
            lambda: next(next_uuid))
        self.assertEqual(result, (
            [{'uuid': 101, 'itemId': 1, 'count': 3}, {'uuid': 303, 'itemId': 2, 'count': 1}],
            [{'uuid': 202, 'itemId': 2, 'count': 2}, {'uuid': 404, 'itemId': 1, 'count': 2}],
        ))
        self.assertEqual(left, [{'uuid': 101, 'itemId': 1, 'count': 5}])
        self.assertEqual(right, [{'uuid': 202, 'itemId': 2, 'count': 3}])

    def test_missing_offer_or_capacity_failure_rejects_both_sides(self):
        left = [{'itemId': 1, 'count': 1}]
        right = [{'itemId': 2, 'count': 1}]
        self.assertIsNone(trading.plan_exchange(left, right,
            [{'itemId': 9, 'count': 1}], [], 20))
        # The right offers two distinct types into the left's full bag.
        full_left = [{'itemId': 1, 'count': 1}, {'itemId': 5, 'count': 1}]
        multi_right = [{'itemId': 2, 'count': 1}, {'itemId': 3, 'count': 1}]
        self.assertIsNone(trading.plan_exchange(full_left, multi_right,
            [{'itemId': 1, 'count': 1}],
            [{'itemId': 2, 'count': 1}, {'itemId': 3, 'count': 1}], 2))
        self.assertEqual(full_left, [{'itemId': 1, 'count': 1}, {'itemId': 5, 'count': 1}])
        self.assertEqual(multi_right, [{'itemId': 2, 'count': 1}, {'itemId': 3, 'count': 1}])
        self.assertEqual(left, [{'itemId': 1, 'count': 1}])
        self.assertEqual(right, [{'itemId': 2, 'count': 1}])

    def test_offers_are_canonicalized_and_bounded(self):
        self.assertEqual(trading.normalize_offers([
            {'itemId': 4, 'count': 2}, {'itemId': 4, 'count': 3}, {'itemId': 2, 'count': 1}
        ]), [{'itemId': 2, 'count': 1}, {'itemId': 4, 'count': 5}])
        self.assertIsNone(trading.normalize_offers([{'itemId': True, 'count': 1}]))


if __name__ == '__main__':
    unittest.main()
