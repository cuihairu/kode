# -*- coding: utf-8 -*-
"""Quest rules (DEMO-GAME-034): pins the pure-function face in
templates/assets/scripts/common/quests.py — catalog shape, accept gates,
progress hooks, readiness, deliver-time collect consumption, reward shape."""

import os
import sys

sys.path.insert(0, os.path.join(
    os.path.dirname(__file__), "..", "..", "templates", "assets", "scripts", "common"))

import unittest

import quests


class QuestCatalogTests(unittest.TestCase):
    def test_all_six_definitions_present(self):
        # normal, sect board, and the 063 caravan escort Task
        self.assertEqual(len(quests.QUESTS), 7)
        self.assertIn("q-main-beasts", quests.QUESTS)
        self.assertIn("q-daily-slaughter", quests.QUESTS)
        self.assertIn("q-weekly-slaughter", quests.QUESTS)
        self.assertIn("q-side-breakthrough", quests.QUESTS)
        self.assertIn("q-caravan-escort", quests.QUESTS)
        self.assertIn("sq-blood-pact", quests.QUESTS)
        self.assertIn("sq-hall-beasts", quests.QUESTS)

    def test_normal_kinds_cover_main_daily_side(self):
        kinds = {d["kind"] for d in quests.QUESTS.values() if d["category"] == quests.QUEST_NORMAL}
        self.assertEqual(kinds, {quests.KIND_MAIN, quests.KIND_DAILY, quests.KIND_SIDE, quests.KIND_WEEKLY})

    def test_caravan_quest_uses_escort_goal(self):
        entry = quests.quest_def("q-caravan-escort")
        self.assertEqual(entry["goalType"], quests.GOAL_ESCORT)
        self.assertEqual(entry["goalCount"], 3)

    def test_sect_quest_is_category_sect(self):
        entry = quests.quest_def("sq-blood-pact")
        self.assertEqual(entry["category"], quests.QUEST_SECT)

    def test_hall_bounty_is_category_sect(self):
        entry = quests.quest_def("sq-hall-beasts")
        self.assertEqual(entry["category"], quests.QUEST_SECT)
        self.assertEqual(entry["goalType"], quests.GOAL_KILL)
        self.assertEqual(entry["goalCount"], 2)

    def test_every_entry_has_full_shape(self):
        for def_id, entry in quests.QUESTS.items():
            for key in ("title", "category", "kind", "goalType", "goalParam",
                        "goalCount", "rewardGold", "rewardExp",
                        "rewardItemId", "rewardItemCount"):
                self.assertIn(key, entry, f"{def_id} missing {key}")
            self.assertGreater(entry["goalCount"], 0)

    def test_unknown_def_is_none(self):
        self.assertIsNone(quests.quest_def("q-nope"))


class AcceptGateTests(unittest.TestCase):
    def test_unknown_quest_rejected(self):
        ok, reason = quests.can_accept([], "q-nope")
        self.assertFalse(ok)
        self.assertEqual(reason, "unknown-quest")

    def test_duplicate_active_rejected(self):
        ok, reason = quests.can_accept(["q-daily-slaughter"], "q-daily-slaughter")
        self.assertFalse(ok)
        self.assertEqual(reason, "already-active")

    def test_fresh_accept_passes(self):
        ok, reason = quests.can_accept([], "q-daily-slaughter")
        self.assertTrue(ok)
        self.assertEqual(reason, "")


class ProgressTests(unittest.TestCase):
    def test_kill_goal_advances_on_kill(self):
        self.assertEqual(quests.progress_on_kill(quests.GOAL_KILL), 1)
        self.assertEqual(quests.progress_on_kill(quests.GOAL_REALM), 0)
        self.assertEqual(quests.progress_on_kill(quests.GOAL_COLLECT), 0)

    def test_kill_ready_at_goal(self):
        self.assertFalse(quests.quest_ready(quests.GOAL_KILL, 2, 3))
        self.assertTrue(quests.quest_ready(quests.GOAL_KILL, 3, 3))

    def test_realm_ready_at_goal(self):
        self.assertFalse(quests.quest_ready(quests.GOAL_REALM, 1, 2))
        self.assertTrue(quests.quest_ready(quests.GOAL_REALM, 2, 2))

    def test_collect_never_ready_by_progress(self):
        # collect goals gate at deliver time, not on progress
        self.assertFalse(quests.quest_ready(quests.GOAL_COLLECT, 99, 3))


class DeliverCheckTests(unittest.TestCase):
    def test_non_collect_passes_bag_through(self):
        bag = [{"itemId": 1, "count": 2}]
        ok, reason, kept = quests.deliver_check(quests.GOAL_KILL, bag, 0, 3)
        self.assertTrue(ok)
        self.assertEqual(reason, "")
        self.assertEqual(kept, bag)

    def test_collect_consumes_exact_amount(self):
        bag = [{"itemId": 1, "count": 5}, {"itemId": 2, "count": 1}]
        ok, _reason, kept = quests.deliver_check(quests.GOAL_COLLECT, bag, 1, 3)
        self.assertTrue(ok)
        self.assertEqual(kept, [{"itemId": 1, "count": 2}, {"itemId": 2, "count": 1}])

    def test_collect_spans_stacks(self):
        bag = [{"itemId": 1, "count": 1}, {"itemId": 1, "count": 2}, {"itemId": 2, "count": 7}]
        ok, _reason, kept = quests.deliver_check(quests.GOAL_COLLECT, bag, 1, 3)
        self.assertTrue(ok)
        self.assertEqual(kept, [{"itemId": 2, "count": 7}])

    def test_collect_refuses_on_shortage(self):
        bag = [{"itemId": 1, "count": 2}]
        ok, reason, kept = quests.deliver_check(quests.GOAL_COLLECT, bag, 1, 3)
        self.assertFalse(ok)
        self.assertEqual(reason, "missing-items")
        self.assertEqual(kept, bag)  # bag untouched on refusal


class RewardSummaryTests(unittest.TestCase):
    def test_summary_shape_matches_catalog(self):
        entry = quests.quest_def("sq-blood-pact")
        self.assertEqual(quests.reward_summary(entry), {
            "gold": 40, "exp": 80, "itemId": 1, "itemCount": 3})

    def test_itemless_quest_zeroes_item_fields(self):
        entry = quests.quest_def("q-side-breakthrough")
        summary = quests.reward_summary(entry)
        self.assertEqual(summary["itemId"], 0)
        self.assertEqual(summary["itemCount"], 0)


class DailyClaimTests(unittest.TestCase):
    def test_daily_task_can_be_claimed_once_per_day_bucket(self):
        self.assertTrue(quests.periodic_claim_allowed(99, 100))
        self.assertFalse(quests.periodic_claim_allowed(100, 100))
        self.assertTrue(quests.periodic_claim_allowed(100, 101))
        weekly = quests.quest_def("q-weekly-slaughter")
        self.assertEqual(weekly["kind"], quests.KIND_WEEKLY)
        self.assertEqual(weekly["goalCount"], 10)


if __name__ == "__main__":
    unittest.main()
