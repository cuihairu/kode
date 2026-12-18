# -*- coding: utf-8 -*-
"""Container rule pins (DEMO-GAME-038).

The container family is three item-entity tiers (StorageBag / SpatialRing
/ StorageSpace) sharing one rule face. Everything here is the pure
judgment the base scripts call; the real-machine drill asserts the same
verdicts against live tables.
"""

import os
import sys
import unittest

sys.path.insert(0, os.path.join(
    os.path.dirname(os.path.abspath(__file__)),
    "..", "..", "templates", "assets", "scripts", "common"))

import containers  # noqa: E402
from cultivation import STACK_MAX, take_stacks  # noqa: E402


class TakeStacksTests(unittest.TestCase):
    """cultivation.take_stacks: the bag-side primitive the container
    store channel uses (the inverse of merge_stack)."""

    def test_take_across_multiple_stacks(self):
        stacks = [
            {"uuid": 11, "itemId": 1, "count": 2},
            {"uuid": 12, "itemId": 2, "count": 5},
            {"uuid": 13, "itemId": 1, "count": 3},
        ]
        result, removed = take_stacks(stacks, 1, 4)
        assert removed == 4
        assert result == [
            {"uuid": 12, "itemId": 2, "count": 5},
            {"uuid": 13, "itemId": 1, "count": 1},
        ]

    def test_take_caps_at_available(self):
        stacks = [{"uuid": 11, "itemId": 1, "count": 2}]
        result, removed = take_stacks(stacks, 1, 9)
        assert removed == 2
        assert result == []

    def test_take_missing_item_keeps_all(self):
        stacks = [{"uuid": 12, "itemId": 2, "count": 5}]
        result, removed = take_stacks(stacks, 1, 3)
        assert removed == 0
        assert result == [{"uuid": 12, "itemId": 2, "count": 5}]

    def test_take_partial_from_first_matching(self):
        stacks = [{"uuid": 11, "itemId": 1, "count": 5}, {"uuid": 12, "itemId": 1, "count": 5}]
        result, removed = take_stacks(stacks, 1, 3)
        assert removed == 3
        assert result == [
            {"uuid": 11, "itemId": 1, "count": 2},
            {"uuid": 12, "itemId": 1, "count": 5},
        ]


class ContainerTierTests(unittest.TestCase):
    def test_tiers_differ_and_ordering(self):
        # the acceptance anchor needs the tiers to be distinguishable:
        # ring < bag < space
        assert containers.tier_capacity("ring") == 4
        assert containers.tier_capacity("bag") == 12
        assert containers.tier_capacity("space") == 40
        assert (
            containers.tier_capacity("ring")
            < containers.tier_capacity("bag")
            < containers.tier_capacity("space")
        )

    def test_unknown_tier_is_zero(self):
        assert containers.tier_capacity("nope") == 0
        assert containers.tier_capacity(None) == 0

    def test_tier_entity_and_table_catalogs_cover_all_tiers(self):
        for tier in containers.CONTAINER_TIERS:
            assert tier in containers.TIER_ENTITY
            assert tier in containers.TIER_TABLE
            assert containers.TIER_TABLE[tier].startswith("tbl_")

    def test_tier_entity_names(self):
        assert containers.TIER_ENTITY["bag"] == "StorageBag"
        assert containers.TIER_ENTITY["ring"] == "SpatialRing"
        assert containers.TIER_ENTITY["space"] == "StorageSpace"


class ContainerStoreTests(unittest.TestCase):
    def test_store_unknown_tier_denied(self):
        ok, reason = containers.can_store("nope", [], 1, 1)
        assert ok is False and reason == "unknown-tier"

    def test_store_bad_item_denied(self):
        ok, reason = containers.can_store("bag", [], 0, 1)
        assert ok is False and reason == "bad-item"
        ok, reason = containers.can_store("bag", [], "sword", 1)
        assert ok is False and reason == "bad-item"

    def test_store_bad_count_denied(self):
        ok, reason = containers.can_store("bag", [], 1, 0)
        assert ok is False and reason == "bad-count"
        ok, reason = containers.can_store("bag", [], 1, -1)
        assert ok is False and reason == "bad-count"
        ok, reason = containers.can_store("bag", [], 1, STACK_MAX * 12 + 1)
        assert ok is False and reason == "bad-count"

    def test_store_into_free_slot(self):
        ok, reason = containers.can_store("ring", [], 7, 3)
        assert ok is True and reason == ""
        merged = containers.store_merge("ring", [], 7, 3)
        assert [(s["itemId"], s["count"]) for s in merged] == [(7, 3)]
        assert merged[0]["uuid"] > 0

    def test_store_merges_into_existing_stack(self):
        contents = [{"itemId": 7, "count": 2}]
        ok, _ = containers.can_store("ring", contents, 7, 5)
        assert ok is True
        merged = containers.store_merge("ring", contents, 7, 5)
        assert [(s["itemId"], s["count"]) for s in merged] == [(7, 7)]
        assert merged[0]["uuid"] > 0
        assert len(merged) == 1  # no slot consumed

    def test_store_split_across_stack_cap_and_slots(self):
        contents = [{"itemId": 7, "count": STACK_MAX - 1}]
        merged = containers.store_merge("bag", contents, 7, 5)
        assert merged[0]["count"] == STACK_MAX
        assert len(merged) == 2  # overflow opened a second slot
        assert (merged[1]["itemId"], merged[1]["count"]) == (7, 4)
        assert merged[0]["uuid"] != merged[1]["uuid"]

    def test_ring_capacity_deny_anchor(self):
        # the drill's deny anchor: a 5th distinct stack does not fit the
        # 4-slot ring while it fits the 12-slot bag
        contents = [{"itemId": i, "count": 1} for i in range(1, 5)]
        ok, reason = containers.can_store("ring", contents, 9, 1)
        assert ok is False and reason == "capacity-full"
        ok, _ = containers.can_store("bag", contents, 9, 1)
        assert ok is True

    def test_partial_fit_is_denied_not_truncated(self):
        # honesty: a partial merge would silently drop items; the gate
        # refuses the whole store instead
        contents = [{"itemId": 1, "count": 1} for _ in range(4)]
        ok, reason = containers.can_store("ring", contents, 9, 5)
        assert ok is False and reason == "capacity-full"

    def test_stack_overflow_beyond_tier_total_is_denied(self):
        # ring: 4 slots x STACK_MAX + 1 cannot ever fit
        ok, reason = containers.can_store("ring", [], 1, STACK_MAX * 4 + 1)
        assert ok is False and reason == "bad-count"


class ContainerTakeTests(unittest.TestCase):
    def test_take_unknown_tier_denied(self):
        ok, reason = containers.can_take(
            "nope", [{"itemId": 1, "count": 1}], 0, 1)
        assert ok is False and reason == "unknown-tier"

    def test_take_bad_slot_denied(self):
        contents = [{"itemId": 1, "count": 1}]
        ok, reason = containers.can_take("bag", contents, 1, 1)
        assert ok is False and reason == "bad-slot"
        ok, reason = containers.can_take("bag", contents, -1, 1)
        assert ok is False and reason == "bad-slot"

    def test_take_bad_count_denied(self):
        contents = [{"itemId": 1, "count": 1}]
        ok, reason = containers.can_take("bag", contents, 0, 0)
        assert ok is False and reason == "bad-count"
        ok, reason = containers.can_take("bag", contents, 0, STACK_MAX + 1)
        assert ok is False and reason == "bad-count"

    def test_take_more_than_stacked_denied(self):
        contents = [{"itemId": 1, "count": 2}]
        ok, reason = containers.can_take("bag", contents, 0, 3)
        assert ok is False and reason == "not-enough"

    def test_take_partial_keeps_slot(self):
        contents = [{"itemId": 5, "count": 8}]
        result, removed = containers.take_split(contents, 0, 3)
        assert removed == {"itemId": 5, "count": 3}
        assert result == [{"itemId": 5, "count": 5}]

    def test_take_all_removes_slot(self):
        contents = [{"itemId": 5, "count": 8}, {"itemId": 6, "count": 1}]
        result, removed = containers.take_split(contents, 0, 8)
        assert removed == {"itemId": 5, "count": 8}
        assert result == [{"itemId": 6, "count": 1}]

    def test_take_from_middle_keeps_order(self):
        contents = [
            {"itemId": 1, "count": 1},
            {"itemId": 2, "count": 2},
            {"itemId": 3, "count": 3},
        ]
        result, removed = containers.take_split(contents, 1, 2)
        assert removed == {"itemId": 2, "count": 2}
        assert [s["itemId"] for s in result] == [1, 3]

    def test_take_caps_at_stacked_count(self):
        contents = [{"itemId": 5, "count": 2}]
        result, removed = containers.take_split(contents, 0, 99)
        assert removed == {"itemId": 5, "count": 2}
        assert result == []


class ContainerRoundTripTests(unittest.TestCase):
    def test_store_then_take_round_trips_exactly(self):
        contents = []
        ok, _ = containers.can_store("space", contents, 42, 60)
        assert ok is True
        contents = containers.store_merge("space", contents, 42, 60)
        stack_uuid = contents[0]["uuid"]
        ok, _ = containers.can_take("space", contents, 0, 60)
        assert ok is True
        contents, removed = containers.take_split(contents, 0, 60)
        assert removed == {"uuid": stack_uuid, "itemId": 42, "count": 60}
        assert contents == []

    def test_contents_stay_jsonable_item_info_dicts(self):
        # the ARRAY<ITEM_INFO> wire shape: uuid, itemId, and count
        merged = containers.store_merge("bag", [], 3, 1)
        assert set(merged[0].keys()) == {"uuid", "itemId", "count"}


if __name__ == "__main__":
    unittest.main()
